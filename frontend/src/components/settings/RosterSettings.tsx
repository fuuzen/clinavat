import { useEffect, useState, type FormEvent } from "react";
import { LoaderCircle, Pencil, Plus, RotateCcw, Sparkles, Trash2, Users } from "lucide-react";
import { api, errorText, post } from "../../api";
import { agentEngines, engineLabel, engineProfiles, type AgentEngine } from "../../engines";
import type { AgentModel, AgentProfile, Overview } from "../../types";
import { effortName } from "../chat/ReasoningEffortControl";
import { serviceTierName, serviceTierSupported, standardServiceTier } from "../chat/ServiceTierControl";
import { RosterMcpField } from "../mcp/ProjectMcpDialog";

interface AgentSettingsCatalogs {
  catalogs: Record<AgentEngine, { models: AgentModel[] }>;
}

type Draft = {
  id?: string;
  builtIn?: boolean;
  preferCrossEngine?: boolean;
  name: string;
  engine: AgentEngine | "";
  slotId: string;
  model: string;
  reasoningEffort: string;
  serviceTier: string;
  access: "read" | "write";
  instructions: string;
  mcpServers: string[] | null;
};

const blank = (engine: AgentEngine | ""): Draft => ({
  name: "", engine, slotId: "", model: "", reasoningEffort: "", serviceTier: "", access: "read", instructions: "", mcpServers: null,
});

function autoEngineLabel(profile: Pick<AgentProfile, "preferCrossEngine">): string {
  return profile.preferCrossEngine ? "自动（优先异构 CLI）" : "自动（跟随主智能体）";
}

/** The user's agent roster: built-in specialists (explorer/coder/verifier/monitor) plus custom child profiles. */
export default function RosterSettings({ overview, onChanged }: { overview: Overview; onChanged?: () => void }) {
  const engines = agentEngines.filter((engine) => overview.slots.some((slot) => slot.engine === engine));
  const [profiles, setProfiles] = useState<AgentProfile[] | null>(null);
  const [catalogs, setCatalogs] = useState<Record<AgentEngine, { models: AgentModel[] }> | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const load = () => api<AgentProfile[]>("/agent-profiles").then(setProfiles, (cause) => setError(errorText(cause)));

  useEffect(() => {
    void load();
    void api<AgentSettingsCatalogs>("/settings/agent").then((view) => setCatalogs(view.catalogs)).catch(() => undefined);
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    setSaving(true);
    setError("");
    const engine = draft.engine || null;
    const body = {
      name: draft.name.trim(),
      engine,
      slotId: engine ? draft.slotId || null : null,
      model: engine ? draft.model.trim() || null : null,
      reasoningEffort: engine ? draft.reasoningEffort.trim() || null : null,
      serviceTier: engine && engineProfiles[engine].serviceTier ? draft.serviceTier.trim() || null : null,
      access: draft.access,
      instructions: draft.instructions.trim() || null,
      mcpServers: draft.mcpServers,
    };
    try {
      await api(draft.id ? `/agent-profiles/${draft.id}` : "/agent-profiles", {
        method: draft.id ? "PUT" : "POST",
        body: JSON.stringify(body),
      });
      setDraft(null);
      await load();
      onChanged?.();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  async function resetBuiltIn(profile: AgentProfile) {
    setError("");
    try {
      await post(`/agent-profiles/${profile.id}/reset`, {});
      if (draft?.id === profile.id) setDraft(null);
      await load();
      onChanged?.();
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  async function remove(profile: AgentProfile) {
    setError("");
    try {
      await api(`/agent-profiles/${profile.id}`, { method: "DELETE" });
      if (draft?.id === profile.id) setDraft(null);
      await load();
      onChanged?.();
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  const selectedEngine = draft?.engine || null;
  const models = selectedEngine ? catalogs?.[selectedEngine]?.models ?? [] : [];
  const selectedModel = models.find((item) => item.id === draft?.model);
  const efforts = selectedModel
    ? selectedModel.reasoningEfforts
    : [...new Map(models.flatMap((item) => item.reasoningEfforts).map((effort) => [effort.value, effort])).values()];
  const tiers = selectedModel
    ? selectedModel.serviceTiers ?? []
    : [...new Map(models.flatMap((item) => item.serviceTiers ?? []).map((tier) => [tier.id, tier])).values()];
  const showServiceTier = !!selectedEngine && (engineProfiles[selectedEngine].serviceTier || tiers.length > 0);
  const currentServiceTier = draft?.serviceTier || null;

  return (
    <div className="roster-settings">
      <div className="settings-section-heading">
        <Users size={17} />
        <h3>智能体名册</h3>
      </div>
      <p className="settings-description">
        内置专职角色（<code>explorer</code> / <code>coder</code> / <code>verifier</code> / <code>monitor</code>）与自定义子智能体均按用户独立保存。
        你可以在这里为每个角色指定默认 CLI、账号、模型、思考强度与角色说明；CLI 留空为「自动选择」时，将按主对话动态选择并跟随你的 CLI 默认配置。
      </p>
      {!profiles && !error && <div className="loading-state">正在读取…</div>}
      {profiles?.map((profile) => {
        const meta = [
          profile.engine ? engineLabel(profile.engine) : autoEngineLabel(profile),
          profile.engine ? (profile.model || "默认模型") : null,
          profile.reasoning_effort ? effortName(profile.reasoning_effort) : null,
          profile.service_tier ? `速度 ${serviceTierName(profile.service_tier)}` : null,
          profile.access === "read" ? "只读" : "可写",
          profile.slot_id ? overview.slots.find((slot) => slot.id === profile.slot_id)?.label : null,
          profile.mcpServers != null ? `MCP ×${profile.mcpServers.length}` : null,
        ].filter(Boolean).join(" · ");
        const rolePreview = profile.builtIn && !profile.customized && profile.summary
          ? profile.summary
          : profile.instructions;
        return (
          <div key={profile.id} className="roster-entry">
            {profile.engine ? (
              <span className={`engine-logo engine-logo-${profile.engine}`} aria-hidden="true" />
            ) : (
              <Sparkles size={14} className="roster-auto-icon" aria-hidden="true" />
            )}
            <strong>{profile.name}</strong>
            {profile.builtIn && (
              <span className={`roster-badge${profile.customized ? " is-custom" : ""}`}>
                {profile.customized ? "内置 · 已自定义" : "内置"}
              </span>
            )}
            <span className="roster-entry-meta">{meta}</span>
            {rolePreview && <span className="roster-entry-role" title={profile.instructions ?? rolePreview}>{rolePreview}</span>}
            <button
              type="button"
              className="icon-button"
              aria-label={`编辑 ${profile.name}`}
              title={`编辑 ${profile.name}`}
              onClick={() => setDraft({
                id: profile.id,
                builtIn: profile.builtIn,
                preferCrossEngine: profile.preferCrossEngine,
                name: profile.name,
                engine: profile.engine ?? "",
                slotId: profile.slot_id ?? "",
                model: profile.model ?? "",
                reasoningEffort: profile.reasoning_effort ?? "",
                serviceTier: profile.service_tier ?? "",
                access: profile.access,
                instructions: profile.instructions ?? "",
                mcpServers: profile.mcpServers ?? null,
              })}
            >
              <Pencil size={13} />
            </button>
            {profile.builtIn ? (
              profile.customized && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`恢复 ${profile.name} 默认配置`}
                  title={`恢复 ${profile.name} 默认配置`}
                  onClick={() => void resetBuiltIn(profile)}
                >
                  <RotateCcw size={13} />
                </button>
              )
            ) : (
              <button
                type="button"
                className="icon-button danger-text"
                aria-label={`删除 ${profile.name}`}
                title={`删除 ${profile.name}`}
                onClick={() => void remove(profile)}
              >
                <Trash2 size={13} />
              </button>
            )}
          </div>
        );
      })}
      {draft ? (
        <form className="roster-form" onSubmit={save}>
          <div className="form-row">
            <label>
              名字
              <input
                value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                required
                maxLength={24}
                pattern="[A-Za-z0-9][A-Za-z0-9_-]*"
                title="字母、数字、- 和 _"
                placeholder="reviewer"
                disabled={saving || !!draft.builtIn}
              />
            </label>
            <label>
              CLI
              <select
                value={draft.engine}
                onChange={(event) => setDraft({
                  ...draft,
                  engine: event.target.value as AgentEngine | "",
                  slotId: "",
                  model: "",
                  reasoningEffort: "",
                  serviceTier: "",
                })}
                disabled={saving}
              >
                <option value="">{autoEngineLabel(draft)}</option>
                {engines.map((engine) => <option key={engine} value={engine}>{engineProfiles[engine].label}</option>)}
                {draft.engine && !engines.includes(draft.engine) && (
                  <option value={draft.engine}>{engineProfiles[draft.engine].label}（当前无可用槽位）</option>
                )}
              </select>
            </label>
          </div>
          <div className="form-row">
            <label>
              读写权限
              <select
                value={draft.access}
                onChange={(event) => setDraft({ ...draft, access: event.target.value as "read" | "write" })}
                disabled={saving}
              >
                <option value="read">只读</option>
                <option value="write">可写（默认在独立 worktree 中）</option>
              </select>
            </label>
            {selectedEngine ? (
              <label>
                账号
                <select value={draft.slotId} onChange={(event) => setDraft({ ...draft, slotId: event.target.value })} disabled={saving}>
                  <option value="">由本系统选择</option>
                  {overview.slots.filter((slot) => slot.engine === selectedEngine).map((slot) => (
                    <option key={slot.id} value={slot.id}>{slot.label}</option>
                  ))}
                </select>
              </label>
            ) : (
              <div className="roster-auto-hint">
                CLI 设为自动选择时，账号与模型随主对话 CLI 的个人默认配置动态解析；如需固定便宜模型（例如为 <code>monitor</code> 指定轻量模型），请先选择具体 CLI。
              </div>
            )}
          </div>
          {selectedEngine && (
            <>
              <div className="form-row">
                <label>
                  模型
                  {models.length > 0 ? (
                    <select
                      value={draft.model}
                      onChange={(event) => {
                        const nextModel = models.find((item) => item.id === event.target.value);
                        setDraft({
                          ...draft,
                          model: event.target.value,
                          reasoningEffort: nextModel && !nextModel.reasoningEfforts.some((item) => item.value === draft.reasoningEffort)
                            ? "" : draft.reasoningEffort,
                          serviceTier: nextModel && !serviceTierSupported(draft.serviceTier || null, nextModel.serviceTiers)
                            ? "" : draft.serviceTier,
                        });
                      }}
                      disabled={saving}
                    >
                      <option value="">跟随账号默认</option>
                      {draft.model && !selectedModel && <option value={draft.model}>{draft.model}（不在当前模型列表中）</option>}
                      {models.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                  ) : (
                    <input
                      value={draft.model}
                      onChange={(event) => setDraft({ ...draft, model: event.target.value })}
                      placeholder="留空使用账号默认"
                      disabled={saving}
                    />
                  )}
                </label>
                <label>
                  思考强度
                  {efforts.length > 0 ? (
                    <select
                      value={draft.reasoningEffort}
                      onChange={(event) => setDraft({ ...draft, reasoningEffort: event.target.value })}
                      disabled={saving}
                    >
                      <option value="">跟随模型默认</option>
                      {draft.reasoningEffort && !efforts.some((item) => item.value === draft.reasoningEffort) && (
                        <option value={draft.reasoningEffort}>{effortName(draft.reasoningEffort)}</option>
                      )}
                      {efforts.map((effort) => <option key={effort.value} value={effort.value}>{effortName(effort.value)}</option>)}
                    </select>
                  ) : (
                    <input
                      value={draft.reasoningEffort}
                      onChange={(event) => setDraft({ ...draft, reasoningEffort: event.target.value })}
                      placeholder="留空使用模型默认"
                      disabled={saving}
                    />
                  )}
                </label>
              </div>
              {showServiceTier && (
                <div className="form-row">
                  <label>
                    速度档位
                    <select
                      value={draft.serviceTier}
                      onChange={(event) => setDraft({ ...draft, serviceTier: event.target.value })}
                      disabled={saving}
                    >
                      <option value="">跟随默认</option>
                      <option value={standardServiceTier}>标准速度</option>
                      {!serviceTierSupported(currentServiceTier, tiers) && (
                        <option value={currentServiceTier!}>{serviceTierName(currentServiceTier, tiers)}</option>
                      )}
                      {tiers.map((tier) => (
                        <option key={tier.id} value={tier.id}>{tier.description ? `${tier.name} · ${tier.description}` : tier.name}</option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </>
          )}
          <RosterMcpField
            value={draft.mcpServers}
            disabled={saving}
            onChange={(mcpServers) => setDraft({ ...draft, mcpServers })}
          />
          <label>
            角色说明
            <textarea
              value={draft.instructions}
              onChange={(event) => setDraft({ ...draft, instructions: event.target.value })}
              rows={4}
              maxLength={8000}
              placeholder="例如：你负责安全审查，关注注入、鉴权和敏感信息泄露。"
              disabled={saving}
            />
          </label>
          <div className="modal-actions">
            <button type="button" className="button button-ghost" onClick={() => setDraft(null)} disabled={saving}>取消</button>
            <button className="button button-primary" disabled={saving || !draft.name.trim()}>
              {saving && <LoaderCircle className="spin" size={15} />}保存
            </button>
          </div>
        </form>
      ) : (
        <button type="button" className="button button-secondary button-small" onClick={() => setDraft(blank(engines[0] ?? ""))}>
          <Plus size={13} />添加智能体
        </button>
      )}
      {error && <div className="inline-error" role="alert">{error}</div>}
    </div>
  );
}
