import { ArrowDown, ArrowUp, Plus, Route, Trash2 } from "lucide-react";
import EndpointFields, { type SshEndpoint } from "./EndpointFields";
import IdentityFields from "./IdentityFields";
import type { JumpHopDraft } from "./host-form";

const maxJumpHosts = 5;

let nextHopId = 0;

export function createJumpHopDraft(initial?: Partial<JumpHopDraft>): JumpHopDraft {
  nextHopId += 1;
  return {
    uid: `hop-${nextHopId}`,
    host: initial?.host || "",
    port: initial?.port || 22,
    username: initial?.username || "",
    ...(initial?.sourceIndex !== undefined ? { sourceIndex: initial.sourceIndex } : {}),
  };
}

function destination(endpoint: SshEndpoint) {
  const address = endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host;
  return `${endpoint.username || "user"}@${address || "host"}`;
}

export default function JumpHostFields({
  enabled,
  onEnabledChange,
  jumps,
  onChange,
  target,
  editing,
  publicKey,
}: {
  enabled: boolean;
  onEnabledChange: (value: boolean) => void;
  jumps: JumpHopDraft[];
  onChange: (value: JumpHopDraft[]) => void;
  target: SshEndpoint;
  editing: boolean;
  publicKey?: string;
}) {
  const multi = jumps.length > 1;
  function updateHop(index: number, next: SshEndpoint) {
    onChange(jumps.map((hop, idx) => (idx === index ? { ...hop, ...next } : hop)));
  }
  function moveHop(index: number, delta: -1 | 1) {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= jumps.length) return;
    const copy = [...jumps];
    const [moved] = copy.splice(index, 1);
    copy.splice(targetIndex, 0, moved);
    onChange(copy);
  }
  function removeHop(index: number) {
    if (jumps.length <= 1) {
      onEnabledChange(false);
      return;
    }
    onChange(jumps.filter((_, idx) => idx !== index));
  }
  function addHop() {
    if (jumps.length >= maxJumpHosts) return;
    onChange([...jumps, createJumpHopDraft()]);
  }

  return (
    <div className="jump-host-section">
      <label className="jump-host-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => onEnabledChange(event.target.checked)}
        />
        <Route size={16} />
        通过跳板机连接
      </label>
      {enabled && (
        <div className="jump-host-fields">
          <p className="host-help">
            按顺序依次经过每一级跳板机，再访问开发机。每一级可使用不同的用户名、端口和密钥，支持仅端口转发的跳板机（最多 {maxJumpHosts} 级）。
          </p>
          {jumps.map((hop, index) => {
            const label = multi ? `第 ${index + 1} 级跳板机` : "跳板机";
            return (
              <div className={multi ? "jump-hop-card" : "jump-hop-single"} key={hop.uid}>
                {multi && (
                  <div className="jump-hop-header">
                    <div className="jump-hop-title">
                      <strong>{label}</strong>
                      {index === 0 && <span className="jump-hop-badge">首跳</span>}
                    </div>
                    <div className="jump-hop-actions">
                      <button
                        type="button"
                        className="icon-button"
                        disabled={index === 0}
                        onClick={() => moveHop(index, -1)}
                        title="上移一级"
                        aria-label={`将${label}上移`}
                      >
                        <ArrowUp size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        disabled={index === jumps.length - 1}
                        onClick={() => moveHop(index, 1)}
                        title="下移一级"
                        aria-label={`将${label}下移`}
                      >
                        <ArrowDown size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => removeHop(index)}
                        title="移除此跳板机"
                        aria-label={`移除${label}`}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                )}
                <EndpointFields
                  prefix={`jump-${hop.uid}-`}
                  label={label}
                  value={hop}
                  onChange={(next) => updateHop(index, next)}
                />
                <IdentityFields
                  name={`jumpPrivateKey-${hop.uid}`}
                  label={label}
                  editing={editing && hop.sourceIndex !== undefined}
                  publicKey={publicKey}
                />
              </div>
            );
          })}
          {jumps.length < maxJumpHosts && (
            <button type="button" className="button button-ghost jump-hop-add" onClick={addHop}>
              <Plus size={14} />
              添加下一级跳板机（{jumps.length}/{maxJumpHosts}）
            </button>
          )}
          <div className="ssh-command-preview">
            <span>对应的 SSH 连接方式</span>
            <code>
              ssh -J {jumps.map((hop) => `${destination(hop)}:${hop.port || 22}`).join(",")} -p {target.port || 22} {destination(target)}
            </code>
          </div>
        </div>
      )}
    </div>
  );
}
