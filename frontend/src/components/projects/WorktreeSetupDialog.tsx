import { useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import { api, errorText } from "../../api";
import type { Project } from "../../types";
import { Modal } from "../Dialogs";

interface Props {
  project: Project;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * The commands the Hub runs for a child agent's work: once in each new Git worktree, and after each coding round of a
 * review loop; .worktreeinclude covers files to copy.
 */
export default function WorktreeSetupDialog({ project, onClose, onSaved }: Props) {
  const [command, setCommand] = useState(project.worktree_setup ?? "");
  const [checks, setChecks] = useState(project.review_checks ?? "");
  const [saving, setSaving] = useState(false);
  const setupChanged = command.trim() !== (project.worktree_setup ?? "");
  const checksChanged = checks.trim() !== (project.review_checks ?? "");
  const [error, setError] = useState("");

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      if (setupChanged) {
        await api(`/projects/${project.id}/worktree-setup`, { method: "PUT", body: JSON.stringify({ command: command.trim() || null }) });
      }
      if (checksChanged) {
        await api(`/projects/${project.id}/review-checks`, { method: "PUT", body: JSON.stringify({ command: checks.trim() || null }) });
      }
      onSaved();
      onClose();
    } catch (cause) {
      setError(errorText(cause));
      setSaving(false);
    }
  }

  return (
    <Modal title="子智能体 worktree 与交付检查" subtitle={project.name} wide onClose={() => { if (!saving) onClose(); }}>
      <form className="modal-form" onSubmit={save}>
        <label>
          初始化命令
          <textarea
            className="sync-rules-editor"
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            disabled={saving}
            spellCheck={false}
            placeholder="pnpm install --offline"
          />
        </label>
        <p className="form-hint">
          可写子智能体默认在自己的 Git worktree 和分支中工作。创建 worktree 后，这条命令在其中执行一次（{project.execution_mode === "local" ? "在宿主机上" : "在开发机上"}，最长 10 分钟），用于安装依赖等准备工作。它由本系统直接执行，不经过审批；失败时只在派生结果中提示。
        </p>
        <p className="form-hint">
          需要带入 worktree 的未跟踪文件（例如 .env）写在仓库根目录的 .worktreeinclude 中，语法与 .gitignore 相同，创建时会从主目录复制。
        </p>
        <label>
          交付检查命令
          <textarea
            className="sync-rules-editor"
            value={checks}
            onChange={(event) => setChecks(event.target.value)}
            disabled={saving}
            spellCheck={false}
            placeholder="npm run check && npm run build"
          />
        </label>
        <p className="form-hint">
          主智能体为可写子智能体开启审查闭环时，每轮编码结束后在它的工作目录根部执行这条命令（{project.execution_mode === "local" ? "在宿主机上" : "在开发机上"}，最长 15 分钟）。失败时连同输出自动退回给子智能体修复，通过后才交给审查员；主智能体也可以按任务另行指定。
        </p>
        {error && <div className="inline-error" role="alert">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="button button-ghost" disabled={saving} onClick={onClose}>取消</button>
          <button className="button button-primary" disabled={saving || (!setupChanged && !checksChanged)}>
            {saving && <LoaderCircle className="spin" size={15} />}
            保存
          </button>
        </div>
      </form>
    </Modal>
  );
}
