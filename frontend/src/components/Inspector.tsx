import { lazy, Suspense, useCallback, useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  ExternalLink,
  Files,
  Folder,
  GitBranch,
  GitCompareArrows,
  LoaderCircle,
  RefreshCw,
  TerminalSquare,
  WifiOff,
  X,
} from "lucide-react";
import { api, errorText } from "../api";
import { hasMultiWindowSupport, useClientShell } from "../client";
import type { DevHost, FileEntry, GitState, Project } from "../types";
import { broadcastWindowEvent } from "../windows/channel";
import { openDetachedWindow, openWorkspaceWindow } from "../windows/launcher";
import { normalizeLineRange, type InspectorTab } from "../windows/types";
import { isClientDirectProject, isClientHost, isClientHostOnline } from "./hosts/client-device";
import FileBrowser from "./workspace/FileBrowser";
import UploadStatus from "./workspace/UploadStatus";
import { useUploads } from "./workspace/useUploads";
const TerminalView = lazy(() => import("./TerminalView"));
const FilePreview = lazy(() => import("./preview/FilePreview"));

export type InspectorTabRequest =
  | { tab: "changes"; id: number }
  | {
      tab: "files";
      path: string;
      kind?: "file" | "directory";
      line?: number;
      endLine?: number;
      id: number;
    };

interface Props {
  tabRequest?: InspectorTabRequest;
  initialTab?: InspectorTab;
  standalone?: boolean;
  project?: Project;
  host?: DevHost;
  refresh: number;
  resizing?: boolean;
  onResizeStart?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onResizeReset?: () => void;
  onClose: () => void;
}

export default function Inspector({
  project,
  host,
  refresh,
  onClose,
  tabRequest,
  initialTab = "files",
  standalone = false,
  resizing = false,
  onResizeStart,
  onResizeReset,
}: Props) {
  const [tab, setTab] = useState<InspectorTab>(initialTab);
  const [path, setPath] = useState("");
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedLocation, setSelectedLocation] = useState<{ line?: number; endLine?: number; locateKey: number }>({
    locateKey: 0,
  });
  const [previewReloads, setPreviewReloads] = useState(0);
  const [git, setGit] = useState<GitState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editorDirty, setEditorDirty] = useState(false);
  const clientShell = useClientShell();
  const multiWindow = hasMultiWindowSupport(clientShell);
  const projectId = project?.id;
  const isClient = isClientHost(host);
  const clientOnline = isClient && isClientHostOnline(host);
  const clientDirect = isClientDirectProject(project, host);
  const usesMirror = !!project && project.execution_mode !== "local" && !clientDirect;
  useEffect(() => {
    setPath("");
    setSelected(null);
    setSelectedLocation({ locateKey: 0 });
    setGit(null);
  }, [project?.id]);
  const load = useCallback(async () => {
    if (!project || tab === "terminal") return;
    setBusy(true);
    setError("");
    try {
      if (tab === "files") {
        const result = await api<{ entries: FileEntry[] }>(
          `/projects/${project.id}/files?path=${encodeURIComponent(path)}`,
        );
        setFiles(result.entries);
      } else setGit(await api<GitState>(`/projects/${project.id}/git`));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }, [project, tab, path]);
  useEffect(() => {
    void load();
  }, [load, refresh]);
  const uploads = useUploads(projectId, () => void load());
  const uploading = !!uploads.progress?.running;
  useEffect(() => {
    if (!editorDirty && !uploading) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [editorDirty, uploading]);
  // Leaving the files tab unmounts the editor; closing the panel also stops uploads.
  const confirmDiscard = () => !editorDirty || window.confirm("文件有未保存的修改，确定放弃吗？");
  const switchTab = (next: InspectorTab) => {
    if (next !== tab && confirmDiscard()) setTab(next);
  };
  useEffect(() => {
    if (!tabRequest || !confirmDiscard()) return;
    setTab(tabRequest.tab);
    if (tabRequest.tab === "files") {
      const cleaned = tabRequest.path.trim().replace(/^\/+|\/+$/g, "");
      const normalized = cleaned === "." ? "" : cleaned;
      if (tabRequest.kind === "directory" || !normalized) {
        setPath(normalized);
        setSelected(null);
        setSelectedLocation((prev) => ({ locateKey: prev.locateKey + 1 }));
      } else {
        setPath(normalized.split("/").slice(0, -1).join("/"));
        setSelected(normalized);
        const range = normalizeLineRange(tabRequest.line, tabRequest.endLine);
        setSelectedLocation((prev) => ({ ...range, locateKey: prev.locateKey + 1 }));
      }
    }
  }, [tabRequest]);
  const close = () => {
    if (confirmDiscard() && (!uploading || window.confirm("文件仍在上传，关闭工作区会中断上传。确定关闭吗？"))) onClose();
  };
  function openFile(entry: FileEntry) {
    if (entry.type === "directory") setPath(entry.path);
    setSelected(entry.type === "file" ? entry.path : null);
    setSelectedLocation((prev) => ({ locateKey: prev.locateKey + 1 }));
  }
  const openLinkedFile = useCallback((target: string) => {
    setPath(target.split("/").slice(0, -1).join("/"));
    setSelected(target);
    setSelectedLocation((prev) => ({ locateKey: prev.locateKey + 1 }));
  }, []);
  const openDetachedPreview = useCallback(
    (filePath: string, fallback: () => void, range?: { line?: number; endLine?: number }) => {
      if (!project) return;
      openDetachedWindow(
        { kind: "preview", projectId: project.id, path: filePath, projectName: project.name, ...range },
        { shell: clientShell, onFallback: fallback },
      );
    },
    [project, clientShell],
  );
  const diff = git?.diff || "";
  const additions = diff
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
  const deletions = diff
    .split("\n")
    .filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
  const detachLabel = multiWindow ? "在新窗口打开工作区" : "在新标签页打开工作区";
  return (
    <aside className={`inspector${standalone ? " inspector-standalone" : ""}`}>
      {!standalone && onResizeStart && (
        <div
          className={`pane-resizer pane-resizer-inspector${resizing ? " is-active" : ""}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整工作区宽度"
          title="拖动调整工作区宽度，双击重置"
          onPointerDown={onResizeStart}
          onDoubleClick={onResizeReset}
        />
      )}
      <header className="inspector-header">
        <span className="inspector-title" title={project?.name || "工作区"}>
          {project && <Folder size={14} aria-hidden="true" />}
          <strong>{project?.name || "工作区"}</strong>
        </span>
        <div>
          <button
            className="inspector-refresh"
            onClick={() => {
              setPreviewReloads((count) => count + 1);
              void load();
            }}
            disabled={busy || !project}
            aria-label="刷新工作区"
          >
            <RefreshCw size={14} className={busy ? "spin" : ""} />
            刷新
          </button>
          <button
            className="icon-button"
            onClick={close}
            aria-label={standalone ? "关闭窗口" : "关闭工作区"}
            title={standalone ? "关闭窗口" : "关闭工作区"}
          >
            <X size={16} />
          </button>
        </div>
      </header>
      <div className="inspector-tabs">
        <button
          className={tab === "files" ? "active" : ""}
          onClick={() => switchTab("files")}
        >
          <Files size={14} />
          文件
        </button>
        <button
          className={tab === "changes" ? "active" : ""}
          onClick={() => switchTab("changes")}
        >
          <GitCompareArrows size={14} />
          变更
        </button>
        <button
          className={tab === "terminal" ? "active" : ""}
          onClick={() => switchTab("terminal")}
        >
          <TerminalSquare size={14} />
          终端
        </button>
        {project && !standalone && (
          <div className="inspector-tab-actions">
            <button
              type="button"
              className="icon-button inspector-tab-detach"
              onClick={() =>
                openWorkspaceWindow(
                  { kind: "inspector", projectId: project.id, projectName: project.name, tab },
                  { shell: clientShell },
                )
              }
              title={detachLabel}
              aria-label={detachLabel}
            >
              <ExternalLink size={14} />
            </button>
          </div>
        )}
      </div>
      {!project ? (
        <div className="inspector-empty">
          <Folder size={30} />
          <strong>为灵感选一个落点</strong>
          <p>
            选择或创建项目后，
            <br />
            在这里浏览文件、审阅变更。
          </p>
        </div>
      ) : (
        <>
          {isClient && !clientOnline && (
            <div className="inspector-error" role="status">
              <span><WifiOff size={13} /> 客户端离线，请在桌面客户端确认连接</span>
            </div>
          )}
          {error && (
            <div className="inspector-error">
              {error}
              <button onClick={() => void load()}>重试</button>
            </div>
          )}
          {tab === "terminal" ? (
            <Suspense
              fallback={
                <div className="loading-state">
                  <LoaderCircle size={18} className="spin" />
                </div>
              }
            >
              <TerminalView key={project.id} projectId={project.id} />
            </Suspense>
          ) : tab === "files" ? (
            <div className="file-browser">
              {selected ? (
                <Suspense
                  fallback={
                    <div className="loading-state">
                      <LoaderCircle size={18} className="spin" />
                    </div>
                  }
                >
                  <FilePreview
                    projectId={project.id}
                    projectName={project.name}
                    path={selected}
                    line={selectedLocation.line}
                    endLine={selectedLocation.endLine}
                    locateKey={selectedLocation.locateKey}
                    refresh={refresh + previewReloads}
                    onBack={() => {
                      setSelected(null);
                      setSelectedLocation((prev) => ({ locateKey: prev.locateKey + 1 }));
                    }}
                    onOpen={openLinkedFile}
                    onDirtyChange={setEditorDirty}
                    onSaved={(saved) => {
                      broadcastWindowEvent({
                        type: "file-saved",
                        projectId: project.id,
                        path: saved.path,
                        etag: saved.etag,
                      });
                    }}
                    onDetach={
                      multiWindow
                        ? (fallback) =>
                            openDetachedPreview(selected, fallback, {
                              line: selectedLocation.line,
                              endLine: selectedLocation.endLine,
                            })
                        : undefined
                    }
                  />
                </Suspense>
              ) : (
                <FileBrowser
                  path={path}
                  entries={files}
                  busy={busy}
                  uploading={uploading}
                  syncedMirror={usesMirror}
                  onNavigate={setPath}
                  onOpen={openFile}
                  onOpenDetached={
                    multiWindow
                      ? (entry) => openDetachedPreview(entry.path, () => openFile(entry))
                      : undefined
                  }
                  onUpload={(picked) => void uploads.start(path, picked)}
                />
              )}
              {uploads.progress && (
                <UploadStatus progress={uploads.progress} onCancel={uploads.cancel} onDismiss={uploads.dismiss} />
              )}
            </div>
          ) : (
            <div className="git-view">
              {busy ? (
                <div className="loading-state">
                  <LoaderCircle size={18} className="spin" />
                </div>
              ) : (
                git && (
                  <>
                    <div className="git-summary">
                      <span>
                        <GitBranch size={14} />
                        {git.branch || "未检出分支"}
                      </span>
                      <span className="diff-stats">
                        <i>+{additions}</i>
                        <b>−{deletions}</b>
                      </span>
                    </div>
                    {!git.status && !git.diff ? (
                      <div className="inspector-empty">
                        <GitCompareArrows size={28} />
                        <strong>工作区干干净净</strong>
                        <p>新的代码变更会出现在这里。</p>
                      </div>
                    ) : (
                      <>
                        <pre className="git-status">{git.status}</pre>
                        <div className="diff-preview">
                          {diff ? (
                            diff.split("\n").map((line, index) => (
                              <div
                                key={index}
                                className={
                                  line.startsWith("+") &&
                                  !line.startsWith("+++")
                                    ? "diff-addition"
                                    : line.startsWith("-") &&
                                        !line.startsWith("---")
                                      ? "diff-deletion"
                                      : line.startsWith("@@")
                                        ? "diff-hunk"
                                        : line.startsWith("diff ")
                                          ? "diff-file"
                                          : ""
                                }
                              >
                                {line || " "}
                              </div>
                            ))
                          ) : (
                            <p className="muted small-text">
                              无文本差异可预览。未跟踪文件请在文件页查看。
                            </p>
                          )}
                        </div>
                      </>
                    )}
                  </>
                )
              )}
            </div>
          )}
        </>
      )}
    </aside>
  );
}
