use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::framing::{encode_stream_data, encode_stream_eof};
use crate::ops::proc::process_tree::{ProcessTree, RunningProcessGuard};
use crate::ops::proc::{resolve_exec_cwd, validate_env};
use crate::ops::{OpContext, RpcCallError, RpcErrorCode, StreamInbound};
use crate::path_guard::clean_native_path;

const MAX_ACTIVE_MCPS: usize = 16;
const MAX_MCP_ARGS: usize = 128;
const MAX_MCP_STREAM_PENDING_BYTES: usize = 4 * 1024 * 1024;
const MCP_STDOUT_CHUNK_BYTES: usize = 64 * 1024;
const MCP_STDERR_TAIL_BYTES: usize = 16 * 1024;
const GRACEFUL_EOF_TIMEOUT: Duration = Duration::from_secs(3);
const DRAIN_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
const CANCEL_REAP_TIMEOUT: Duration = Duration::from_secs(1);
const CANCEL_DRAIN_TIMEOUT: Duration = Duration::from_millis(300);

struct TailBuffer {
    buf: VecDeque<u8>,
    max_bytes: usize,
}

impl TailBuffer {
    fn new(max_bytes: usize) -> Self { Self { buf: VecDeque::new(), max_bytes } }

    fn push(&mut self, chunk: &[u8]) {
        if self.max_bytes == 0 || chunk.is_empty() { return; }
        if chunk.len() >= self.max_bytes {
            self.buf.clear();
            self.buf.extend(&chunk[chunk.len() - self.max_bytes..]);
            return;
        }
        let overflow = (self.buf.len() + chunk.len()).saturating_sub(self.max_bytes);
        if overflow > 0 { self.buf.drain(..overflow); }
        self.buf.extend(chunk);
    }

    fn to_lossy_string(&self) -> String {
        let (a, b) = self.buf.as_slices();
        let mut raw = Vec::with_capacity(a.len() + b.len());
        raw.extend_from_slice(a);
        raw.extend_from_slice(b);
        crate::shell::decode_process_output(&raw)
    }
}

struct McpSession {
    stream_id: u32,
    tree: Arc<ProcessTree>,
    cancel: CancellationToken,
}

impl McpSession {
    fn terminate(&self) {
        self.cancel.cancel();
        self.tree.terminate();
    }
}

#[derive(Default)]
pub struct McpStore {
    sessions: Mutex<HashMap<String, Arc<McpSession>>>,
}

impl McpStore {
    pub fn new() -> Self { Self::default() }

    fn is_full(&self) -> bool {
        self.sessions.lock().map(|g| g.len() >= MAX_ACTIVE_MCPS).unwrap_or(false)
    }

    fn insert(&self, mcp_id: String, session: Arc<McpSession>) -> Result<(), RpcCallError> {
        let mut guard = self.sessions.lock()
            .map_err(|_| RpcCallError::new(RpcErrorCode::InternalError, "mcp store lock poisoned"))?;
        if guard.len() >= MAX_ACTIVE_MCPS {
            return Err(RpcCallError::new(
                RpcErrorCode::Conflict,
                format!("maximum active MCP sessions reached ({MAX_ACTIVE_MCPS})"),
            ));
        }
        guard.insert(mcp_id, session);
        Ok(())
    }

    fn remove(&self, mcp_id: Option<&str>, stream_id: Option<u32>) -> Option<Arc<McpSession>> {
        let mut guard = self.sessions.lock().ok()?;
        if let Some(id) = mcp_id {
            if let Some(session) = guard.remove(id) { return Some(session); }
        }
        if let Some(sid) = stream_id {
            let matched = guard.iter().find(|(_, s)| s.stream_id == sid).map(|(k, _)| k.clone());
            if let Some(key) = matched { return guard.remove(&key); }
        }
        None
    }

    pub fn shutdown_all(&self) {
        if let Ok(mut guard) = self.sessions.lock() {
            for (_, session) in guard.drain() { session.terminate(); }
        }
    }
}

impl Drop for McpStore {
    fn drop(&mut self) { self.shutdown_all(); }
}

#[derive(Debug, Deserialize)]
struct McpSpawnParams {
    #[serde(rename = "streamId")]
    stream_id: u32,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    cwd: Option<String>,
    root: Option<String>,
    env: Option<HashMap<String, String>>,
}

pub async fn handle_mcp_spawn(params: Option<Value>, ctx: &OpContext) -> Result<Value, RpcCallError> {
    let input: McpSpawnParams = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|e| RpcCallError::invalid(e.to_string()))?;
    let stream_id = input.stream_id;
    if stream_id == 0 { return Err(RpcCallError::invalid("streamId must be positive")); }
    let command = input.command.trim();
    if command.is_empty() || command.contains('\0') {
        return Err(RpcCallError::invalid("command must be non-empty and must not contain NUL bytes"));
    }
    if input.args.len() > MAX_MCP_ARGS || input.args.iter().any(|arg| arg.contains('\0')) {
        return Err(RpcCallError::invalid(format!("args exceed limit ({MAX_MCP_ARGS}) or contain NUL bytes")));
    }

    let extra_env = validate_env(input.env.as_ref())?;
    let cwd = resolve_mcp_cwd(ctx, input.root.as_deref(), input.cwd.as_deref())?;
    if ctx.state.mcps.is_full() {
        return Err(RpcCallError::new(RpcErrorCode::Conflict, format!("maximum active MCP sessions reached ({MAX_ACTIVE_MCPS})")));
    }

    let mut cmd = Command::new(command);
    cmd.args(&input.args).current_dir(&cwd)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in extra_env { cmd.env(k, v); }
    ProcessTree::configure_command(&mut cmd);

    let mut child = cmd.spawn()?;
    let (Some(stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
        return Err(RpcCallError::new(RpcErrorCode::InternalError, "failed to capture MCP stdio pipes"));
    };

    let tree = ProcessTree::from_child(child);
    let mut spawn_guard = RunningProcessGuard::new(Arc::clone(&tree));
    let pid = tree.pid();
    let mcp_id = generate_mcp_id();

    let (stream_cancel, inbound_rx, pending_bytes) =
        ctx.register_duplex_stream(stream_id, MAX_MCP_STREAM_PENDING_BYTES)?;
    let session = Arc::new(McpSession { stream_id, tree: Arc::clone(&tree), cancel: stream_cancel.clone() });
    if let Err(err) = ctx.state.mcps.insert(mcp_id.clone(), Arc::clone(&session)) {
        ctx.unregister_stream(stream_id);
        return Err(err);
    }
    spawn_guard.disarm();

    // Drain stderr independently from startup so a chatty MCP server never deadlocks on a full pipe.
    let stderr_tail = Arc::new(Mutex::new(TailBuffer::new(MCP_STDERR_TAIL_BYTES)));
    let stderr_buf = Arc::clone(&stderr_tail);
    let stderr_task = tokio::spawn(async move {
        let mut stderr = stderr;
        let mut buf = [0u8; 8192];
        while let Ok(n) = stderr.read(&mut buf).await {
            if n == 0 { break; }
            if let Ok(mut guard) = stderr_buf.lock() { guard.push(&buf[..n]); }
        }
    });

    spawn_inbound_pump(stdin, inbound_rx, pending_bytes, Arc::clone(&tree), stream_cancel.clone());
    spawn_outbound_coordinator(ctx.clone(), mcp_id.clone(), session, stdout, stderr_task, stderr_tail);
    Ok(json!({ "mcpId": mcp_id, "streamId": stream_id, "pid": pid }))
}

fn spawn_inbound_pump(
    stdin: ChildStdin, mut inbound_rx: mpsc::UnboundedReceiver<StreamInbound>,
    pending_bytes: Arc<AtomicUsize>, tree: Arc<ProcessTree>, cancel: CancellationToken,
) {
    tokio::spawn(async move {
        let mut stdin = Some(stdin);
        loop {
            tokio::select! {
                _ = cancel.cancelled() => { drop(stdin.take()); tree.terminate(); break; }
                maybe = inbound_rx.recv() => match maybe {
                    Some(StreamInbound::Data(bytes)) => {
                        pending_bytes.fetch_sub(bytes.len(), Ordering::Relaxed);
                        if let Some(writer) = stdin.as_mut() {
                            let ok = tokio::select! {
                                _ = cancel.cancelled() => { tree.terminate(); false }
                                res = async { writer.write_all(&bytes).await?; writer.flush().await } => res.is_ok(),
                            };
                            if !ok {
                                drop(stdin.take());
                                if cancel.is_cancelled() { break; }
                            }
                        }
                    }
                    Some(StreamInbound::Eof(_)) => {
                        drop(stdin.take());
                        tokio::select! {
                            _ = cancel.cancelled() => { tree.terminate(); }
                            _ = tree.wait() => {}
                            _ = tokio::time::sleep(GRACEFUL_EOF_TIMEOUT) => { tree.terminate(); }
                        }
                        break;
                    }
                    None => { drop(stdin.take()); tree.terminate(); break; }
                }
            }
        }
    });
}

fn spawn_outbound_coordinator(
    ctx: OpContext, mcp_id: String, session: Arc<McpSession>,
    stdout: ChildStdout, mut stderr_task: JoinHandle<()>, stderr_tail: Arc<Mutex<TailBuffer>>,
) {
    tokio::spawn(async move {
        let stream_id = session.stream_id;
        let stream_cancel = session.cancel.clone();
        let mut response_rx = ctx.response_sent.clone();
        // Wait until RPC_RESPONSE has been queued so Hub binds the stream before receiving StreamData.
        let ready = tokio::select! {
            _ = stream_cancel.cancelled() => false,
            _ = ctx.cancel.cancelled() => false,
            res = response_rx.wait_for(|sent| *sent) => res.is_ok(),
        };
        if !ready {
            session.terminate();
            stderr_task.abort();
            ctx.state.mcps.remove(Some(&mcp_id), Some(stream_id));
            ctx.unregister_stream(stream_id);
            return;
        }

        let (out_tx, out_cancel, out_tree) =
            (ctx.outbound_tx.clone(), stream_cancel.clone(), Arc::clone(&session.tree));
        let mut stdout_task = tokio::spawn(async move {
            let mut stdout = stdout;
            let mut buf = vec![0u8; MCP_STDOUT_CHUNK_BYTES];
            loop {
                let read_res = tokio::select! {
                    _ = out_cancel.cancelled() => break,
                    res = stdout.read(&mut buf) => res,
                };
                match read_res {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let Ok(frame) = encode_stream_data(stream_id, Bytes::copy_from_slice(&buf[..n])) else { break };
                        let send_ok = tokio::select! {
                            _ = out_cancel.cancelled() => false,
                            res = out_tx.send(frame) => res.is_ok(),
                        };
                        if !send_ok { out_cancel.cancel(); out_tree.terminate(); break; }
                    }
                }
            }
        });

        let exited_status: Option<ExitStatus> = tokio::select! {
            res = session.tree.wait() => res.ok(),
            _ = stream_cancel.cancelled() => None,
            _ = ctx.cancel.cancelled() => None,
        };
        let final_status = if let Some(status) = exited_status {
            join_with_timeout(&mut stdout_task, DRAIN_WAIT_TIMEOUT).await;
            join_with_timeout(&mut stderr_task, DRAIN_WAIT_TIMEOUT).await;
            Some(status)
        } else {
            session.terminate();
            let status = tokio::time::timeout(CANCEL_REAP_TIMEOUT, session.tree.wait())
                .await.ok().and_then(Result::ok);
            join_with_timeout(&mut stdout_task, CANCEL_DRAIN_TIMEOUT).await;
            join_with_timeout(&mut stderr_task, CANCEL_DRAIN_TIMEOUT).await;
            status
        };

        stream_cancel.cancel();
        ctx.state.mcps.remove(Some(&mcp_id), Some(stream_id));
        ctx.unregister_stream(stream_id);

        let (exit_code, signal) = final_status.as_ref().map(extract_raw_exit_info).unwrap_or((None, None));
        let stderr_tail_str = stderr_tail.lock().map(|g| g.to_lossy_string()).unwrap_or_default();
        let meta = json!({ "exitCode": exit_code, "signal": signal, "stderrTail": stderr_tail_str });
        if let Ok(eof) = encode_stream_eof(stream_id, Some(&meta)) {
            let _ = ctx.outbound_tx.send(eof).await;
        }
    });
}

#[derive(Debug, Deserialize)]
struct McpCloseParams {
    #[serde(rename = "mcpId")]
    mcp_id: Option<String>,
    #[serde(rename = "streamId")]
    stream_id: Option<u32>,
}

pub async fn handle_mcp_close(params: Option<Value>, ctx: &OpContext) -> Result<Value, RpcCallError> {
    let input: McpCloseParams = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|e| RpcCallError::invalid(e.to_string()))?;
    let mcp_id = input.mcp_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let stream_id = input.stream_id.filter(|&id| id > 0);
    if mcp_id.is_none() && stream_id.is_none() {
        return Err(RpcCallError::invalid("mcpId or streamId is required"));
    }
    if let Some(session) = ctx.state.mcps.remove(mcp_id, stream_id) {
        session.terminate();
        ctx.unregister_stream(session.stream_id);
    } else if let Some(sid) = stream_id {
        ctx.unregister_stream(sid);
    }
    Ok(json!({ "ok": true }))
}

fn resolve_mcp_cwd(ctx: &OpContext, root: Option<&str>, cwd: Option<&str>) -> Result<PathBuf, RpcCallError> {
    let root_trimmed = root.map(str::trim).filter(|s| !s.is_empty());
    let cwd_trimmed = cwd.map(str::trim).filter(|s| !s.is_empty());
    if let Some(root_str) = root_trimmed {
        return resolve_exec_cwd(ctx.platform, Some(root_str), cwd_trimmed.unwrap_or(""));
    }
    if let Some(dir) = cwd_trimmed {
        return resolve_exec_cwd(ctx.platform, None, dir);
    }
    if !ctx.homedir.trim().is_empty() {
        let home = PathBuf::from(ctx.homedir.trim());
        if home.is_dir() { return Ok(clean_native_path(ctx.platform, &home)); }
    }
    if let Some(home) = dirs::home_dir().filter(|p| p.is_dir()) {
        return Ok(clean_native_path(ctx.platform, &home));
    }
    std::env::current_dir().map(|p| clean_native_path(ctx.platform, &p)).map_err(RpcCallError::from)
}

fn extract_raw_exit_info(status: &ExitStatus) -> (Option<i32>, Option<i32>) {
    #[cfg(unix)]
    let sig = { use std::os::unix::process::ExitStatusExt; status.signal() };
    #[cfg(not(unix))]
    let sig: Option<i32> = None;
    (status.code(), sig)
}

async fn join_with_timeout(handle: &mut JoinHandle<()>, limit: Duration) {
    if tokio::time::timeout(limit, &mut *handle).await.is_err() { handle.abort(); }
}

fn generate_mcp_id() -> String {
    let mut raw = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut raw);
    let mut out = String::with_capacity(20);
    out.push_str("mcp-");
    for b in raw { use std::fmt::Write; let _ = write!(&mut out, "{b:02x}"); }
    out
}
