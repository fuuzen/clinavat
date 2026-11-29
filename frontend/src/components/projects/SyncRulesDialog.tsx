import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { FolderSync, HardDrive, LoaderCircle, RefreshCw } from "lucide-react";
import { api, errorText, formatBytes, post } from "../../api";
import type { DevHost, Project, ProjectUsage, SyncRules, SyncScan } from "../../types";
import { Modal } from "../Dialogs";
import { isClientHost, isClientHostOnline } from "../hosts/client-device";
import { groupByDirectory, literalIgnore } from "./linkGroups";
import SyncScanSummary from "./SyncScanSummary";

interface Props {
  project: Project;
  host?: DevHost;
  /** Project paths to add as rules, such as symbolic links the sync skips. */
  append?: string[];
  onClose: () => void;
  onSaved: () => void;
}

function withAppended(rules: string, paths: string[]): string {
  const existing = new Set(rules.split(/\r?\n/).map((line) => line.trim()));
  const additions = paths.map(literalIgnore).filter((rule) => !existing.has(rule));
  if (!additions.length) return rules;
  const base = rules.trimEnd();
  return `${base}${base ? "\n" : ""}# 无法同步的软链接\n${additions.join("\n")}\n`;
}

function toggleRulePath(rules: string, path: string): string {
  const target = literalIgnore(path);
  const lines = rules.split(/\r?\n/);
  const matched = lines.some((line) => line.trim() === target);
  if (matched) {
    const remaining = lines.filter((line) => line.trim() !== target);
    const trimmed = remaining.join("\n").trimEnd();
    return trimmed ? `${trimmed}\n` : "";
  }
  const base = rules.trimEnd();
  return `${base}${base ? "\n" : ""}${target}\n`;
}

export default function SyncRulesDialog({ project, host, append, onClose, onSaved }: Props) {
  const [loaded, setLoaded] = useState<SyncRules | null>(null);
  const [rules, setRules] = useState("");
  const [usage, setUsage] = useState<ProjectUsage | null>(null);
  const [scan, setScan] = useState<SyncScan | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const isClient = isClientHost(host);
  const clientOnline = isClient && isClientHostOnline(host);
  const canScan = !isClient && project.execution_mode !== "local";
  const busy = saving || syncing;

  const loadUsage = useCallback(async () => {
    try {
      const result = await api<ProjectUsage>(`/projects/${project.id}/usage`);
      if (result.mirrorBytes !== null) setUsage(result);
    } catch {
      // Usage display is informational.
    }
  }, [project.id]);

  const runScan = useCallback(async () => {
    if (!canScan) return;
    setScanning(true);
    setScanError("");
    try {
      setScan(await post<SyncScan>(`/projects/${project.id}/sync-scan`, {}));
    } catch (cause) {
      setScanError(errorText(cause));
    } finally {
      setScanning(false);
    }
  }, [canScan, project.id]);

  useEffect(() => {
    let cancelled = false;
    api<SyncRules>(`/projects/${project.id}/sync-rules`).then((result) => {
      if (cancelled) return;
      setLoaded(result);
      setRules(withAppended(result.rules, append ?? []));
    }, (cause) => {
      if (!cancelled) setError(errorText(cause));
    });
    void loadUsage();
    if (canScan) void runScan();
    return () => {
      cancelled = true;
    };
  }, [project.id, append, canScan, loadUsage, runScan]);

  const excluded = useMemo(() => {
    const activeLines = new Set(rules.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
    const paths = new Set<string>();
    if (!scan) return paths;
    for (const entry of scan.entries) {
      if (activeLines.has(literalIgnore(entry.path))) paths.add(entry.path);
    }
    for (const { directory, items } of groupByDirectory(scan.links)) {
      if (directory && items.length > 1) {
        if (activeLines.has(literalIgnore(directory))) paths.add(directory);
      } else {
        for (const link of items) {
          if (activeLines.has(literalIgnore(link.path))) paths.add(link.path);
        }
      }
    }
    return paths;
  }, [rules, scan]);

  async function syncNow() {
    setSyncing(true);
    setError("");
    try {
      await post(`/projects/${project.id}/sync`);
      onSaved();
      void loadUsage();
      if (canScan) void runScan();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSyncing(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await api(`/projects/${project.id}/sync-rules`, { method: "PUT", body: JSON.stringify({ rules }) });
      onSaved();
      onClose();
    } catch (cause) {
      setError(errorText(cause));
      setSaving(false);
    }
  }

  return (
    <Modal title="镜像同步管理" subtitle={project.name} wide onClose={() => { if (!busy) onClose(); }}>
      <form className="modal-form" onSubmit={save}>
        <div className="sync-manage-bar">
          <span className="sync-manage-usage">
            <HardDrive size={13} aria-hidden="true" />
            {usage ? `当前镜像占用 ${formatBytes(usage.mirrorBytes ?? 0)}` : "Mutagen 镜像同步"}
          </span>
          <div className="sync-manage-actions">
            {canScan && (
              <button
                type="button"
                className="button button-ghost button-small"
                disabled={scanning || busy}
                onClick={() => void runScan()}
              >
                <RefreshCw size={13} className={scanning ? "spin" : ""} />
                {scanning ? "扫描中…" : "重新扫描"}
              </button>
            )}
            <button
              type="button"
              className="button button-ghost button-small"
              disabled={busy || project.sync_status === "CREATING" || (isClient && !clientOnline)}
              title={isClient && !clientOnline ? "客户端离线，请在桌面客户端确认连接" : project.sync_status === "CREATING" ? "同步完成后可用" : "强制同步"}
              onClick={() => void syncNow()}
            >
              {syncing ? <LoaderCircle size={13} className="spin" /> : <FolderSync size={13} />}
              {syncing ? "同步中…" : "立即同步"}
            </button>
          </div>
        </div>
        {canScan && (
          scanning && !scan ? (
            <div className="sync-scan sync-scan-loading">
              <LoaderCircle size={15} className="spin" />
              <span>正在扫描开发机目录中体积最大的文件与目录…</span>
            </div>
          ) : scanError && !scan ? (
            <div className="inline-error" role="alert">
              {scanError}
            </div>
          ) : scan ? (
            <SyncScanSummary
              scan={scan}
              excluded={excluded}
              disabled={!loaded || busy}
              headingPrefix="当前待同步约"
              hint="勾选的路径会实时加入下方排除规则，保存后将从镜像中移除（开发机上的原文件保留）。"
              onToggle={(path) => setRules((current) => toggleRulePath(current, path))}
            />
          ) : null
        )}
        <label>
          当前同步排除规则
          <textarea
            className="sync-rules-editor"
            value={rules}
            onChange={(event) => setRules(event.target.value)}
            disabled={!loaded || busy}
            spellCheck={false}
            placeholder={"/runs\n/third_party/bin"}
          />
        </label>
        <p className="form-hint">
          每行一条 Mutagen 忽略规则：# 开头为注释，! 表示重新包含，以 / 开头只匹配项目根目录下的路径。规则由 Clinavat 保存，不会在开发机上写文件；Git 忽略的未跟踪文件会自动排除。
        </p>
        <p className="form-hint">
          只有同步已完成、项目中没有运行的对话时才能保存。保存后按新规则在后台重新同步：新排除的路径从镜像中移除（开发机上的文件保留），不再排除的路径从开发机拉取。
        </p>
        {loaded && (
          <details className="sync-rules-defaults">
            <summary>内置规则（始终生效）</summary>
            <code>{loaded.defaults.join("  ")}</code>
          </details>
        )}
        {error && <div className="inline-error" role="alert">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="button button-ghost" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="button button-primary" disabled={!loaded || busy || rules === loaded.rules}>
            {saving && <LoaderCircle className="spin" size={15} />}
            {saving ? "正在检查同步状态…" : "保存并重新同步"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
