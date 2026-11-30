import { useCallback, useEffect, useState } from "react";
import { FileText, LoaderCircle, RefreshCw, Square, Timer, X } from "lucide-react";
import { api, errorText, formatTime, post } from "../../api";
import type { Project, ProjectJobStatus, ProjectJobView } from "../../types";

interface Props {
  project: Project;
  onClose: () => void;
  onNotice: (message: string, kind?: "error" | "success") => void;
}

const statusLabels: Record<ProjectJobStatus, string> = {
  running: "运行中",
  exited: "已结束",
  stopped: "已停止",
  lost: "已丢失",
};

function statusText(job: ProjectJobView): string {
  return job.status === "exited" ? `${statusLabels.exited} · 退出码 ${job.exitCode}` : statusLabels[job.status];
}

/** Lists the project's jobs: processes agents started with clinavat-job to keep running after their conversation. */
export default function ProjectJobsDialog({ project, onClose, onNotice }: Props) {
  const [jobs, setJobs] = useState<ProjectJobView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [logName, setLogName] = useState<string | null>(null);
  const [log, setLog] = useState("");
  const [logLoading, setLogLoading] = useState(false);
  const [stopping, setStopping] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError("");
    try {
      const list = await api<ProjectJobView[]>(`/projects/${project.id}/jobs`, { signal });
      if (!signal?.aborted) setJobs(list);
    } catch (cause) {
      if (!signal?.aborted) setError(errorText(cause));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [project.id]);

  const loadLog = useCallback(async (name: string) => {
    setLogName(name);
    setLogLoading(true);
    try {
      const result = await api<{ log: string }>(`/projects/${project.id}/jobs/${encodeURIComponent(name)}/logs?lines=300`);
      setLog(result.log);
    } catch (cause) {
      setLog("");
      onNotice(errorText(cause));
    } finally {
      setLogLoading(false);
    }
  }, [onNotice, project.id]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const receive = (event: Event) => {
      if ((event as CustomEvent<{ projectId?: string }>).detail.projectId === project.id) void load();
    };
    window.addEventListener("clinavat:project-jobs", receive);
    return () => {
      controller.abort();
      window.removeEventListener("clinavat:project-jobs", receive);
    };
  }, [load, project.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function stop(name: string) {
    if (!window.confirm(`停止后台作业「${name}」？它的整个进程组都会被终止。`)) return;
    setStopping(name);
    try {
      await post(`/projects/${project.id}/jobs/${encodeURIComponent(name)}/stop`);
      onNotice(`已停止后台作业「${name}」`, "success");
      await load();
    } catch (cause) {
      onNotice(errorText(cause));
    } finally {
      setStopping(null);
    }
  }

  return (
    <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal modal-wide memory-modal" role="dialog" aria-modal="true" aria-label={`${project.name} 后台作业`}>
        <div className="modal-header">
          <div>
            <h2 className="memory-modal-heading">
              <Timer size={18} aria-hidden="true" />
              <span>后台作业</span>
              <span className="badge">{project.name}</span>
            </h2>
            <p>智能体用 clinavat-job 启动、需要在对话结束后继续运行的进程。它们不占用账号槽位，结束时会通知启动它的对话。</p>
          </div>
          <div className="project-jobs-header-actions">
            <button type="button" className="icon-button" disabled={loading} onClick={() => void load()} title="刷新" aria-label="刷新后台作业">
              <RefreshCw size={14} className={loading ? "spin" : undefined} aria-hidden="true" />
            </button>
            <button type="button" className="icon-button" onClick={onClose} aria-label="关闭后台作业">
              <X size={17} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="memory-modal-body">
          {loading && !jobs.length ? (
            <div className="loading-state">
              <LoaderCircle size={18} className="spin" aria-hidden="true" />
              <span>正在读取后台作业…</span>
            </div>
          ) : error ? (
            <div className="inline-error">{error}</div>
          ) : jobs.length === 0 ? (
            <div className="memory-empty">
              <Timer size={24} aria-hidden="true" />
              <strong>暂无后台作业</strong>
              <p>智能体用 clinavat-job start 启动的作业会显示在这里，已结束的作业保留 7 天。</p>
            </div>
          ) : (
            <div className="memory-modal-list">
              {jobs.map((job) => (
                <article key={`${job.name}-${job.startedAt}`} className="memory-modal-item">
                  <div className="memory-modal-item-head">
                    <code className="memory-modal-key">{job.name}</code>
                    <span className={`project-job-status project-job-${job.status}`}>{statusText(job)}</span>
                    <time className="memory-modal-time" title={job.startedAt}>
                      {formatTime(job.startedAt)}{job.finishedAt ? ` → ${formatTime(job.finishedAt)}` : ""}
                    </time>
                    <div className="memory-modal-item-actions">
                      <button type="button" className="icon-button" onClick={() => void loadLog(job.name)} title="查看日志" aria-label={`查看作业 ${job.name} 的日志`}>
                        <FileText size={13} aria-hidden="true" />
                      </button>
                      {job.status === "running" && (
                        <button
                          type="button"
                          className="icon-button danger-text"
                          disabled={stopping === job.name}
                          onClick={() => void stop(job.name)}
                          title="停止作业"
                          aria-label={`停止作业 ${job.name}`}
                        >
                          {stopping === job.name ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <Square size={13} aria-hidden="true" />}
                        </button>
                      )}
                    </div>
                  </div>
                  <pre className="memory-modal-content">{job.command}</pre>
                  {logName === job.name && (
                    <pre className="memory-modal-content project-job-log">
                      {logLoading ? "正在读取日志…" : log || "（日志为空）"}
                    </pre>
                  )}
                </article>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
