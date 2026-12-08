import { useCallback, useEffect, useState, type FormEvent } from "react";
import { FolderSync, LoaderCircle } from "lucide-react";
import { api, errorText, formatBytes, post } from "../../api";
import type { DevHost, Project, ProjectUsage, SyncRules, SyncScan } from "../../types";
import { Modal } from "../Dialogs";
import { isClientHost, isClientHostOnline } from "../hosts/client-device";
import SyncRulesPanel, { appendRulePaths } from "./SyncRulesPanel";

interface Props {
  project: Project;
  host?: DevHost;
  /** Project paths to add as rules, such as symbolic links the sync skips. */
  append?: string[];
  onClose: () => void;
  onSaved: () => void;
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
      setRules(appendRulePaths(result.rules, append ?? [], "# 无法同步的软链接"));
    }, (cause) => {
      if (!cancelled) setError(errorText(cause));
    });
    void loadUsage();
    if (canScan) void runScan();
    return () => {
      cancelled = true;
    };
  }, [project.id, append, canScan, loadUsage, runScan]);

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
        <SyncRulesPanel
          summaryLabel={usage ? `当前镜像占用 ${formatBytes(usage.mirrorBytes ?? 0)}` : isClient ? "客户端镜像同步" : "Mutagen 镜像同步"}
          canScan={canScan}
          scan={scan}
          scanning={scanning}
          scanError={scanError}
          onRescan={() => void runScan()}
          extraActions={(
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
          )}
          rules={rules}
          onChangeRules={setRules}
          defaults={loaded?.defaults ?? null}
          disabled={!loaded || busy}
          scanHeadingPrefix="当前待同步约"
          scanHint="勾选的路径会实时加入下方排除规则，保存后将从镜像中移除（开发机上的原文件保留）。"
          secondaryHint="只有同步已完成、项目中没有运行的对话时才能保存（首次同步或重建失败时可直接调整规则重新同步）。保存后按新规则在后台重新同步：新排除的路径从镜像中移除（开发机上的文件保留），不再排除的路径从开发机拉取。"
        />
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
