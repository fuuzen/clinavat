import { useId } from "react";
import type { AgentModelServiceTier } from "../../types";

interface Props {
  tiers: AgentModelServiceTier[];
  /** The conversation's own choice: null follows the defaults, "default" pins the standard speed. */
  value: string | null;
  /** What the defaults resolve to for the selected model: the user's own tier, then the model's. */
  defaultTier: string | null;
  loading: boolean;
  onChange: (value: string | null) => void;
}

export const standardServiceTier = "default";

const knownServiceTierNames: Record<string, string> = {
  priority: "Fast",
  fast: "Fast",
  ultrafast: "Ultrafast",
  flex: "Flex",
};

// Tier names come from the CLI's catalog, such as Fast or Ultrafast; known IDs fall back when no catalog is passed.
export function serviceTierName(id: string | null | undefined, tiers: AgentModelServiceTier[] = []): string {
  if (!id || id === standardServiceTier) return "标准";
  return tiers.find((tier) => tier.id === id)?.name || knownServiceTierNames[id] || id;
}

/** Whether a tier still applies on a model: following the defaults and the standard speed always do. */
export function serviceTierSupported(id: string | null | undefined, tiers: AgentModelServiceTier[] = []): boolean {
  return !id || id === standardServiceTier || tiers.some((tier) => tier.id === id);
}

export default function ServiceTierControl(props: Props) {
  const noteId = useId();
  const unknownTier = !serviceTierSupported(props.value, props.tiers);
  const options: { value: string | null; name: string; description?: string }[] = [
    { value: null, name: "默认", description: `跟随默认（${serviceTierName(props.defaultTier, props.tiers)}）` },
    { value: standardServiceTier, name: "标准", description: "标准速度" },
    ...props.tiers.map((tier) => ({ value: tier.id, name: tier.name, description: tier.description })),
    ...unknownTier ? [{ value: props.value, name: props.value! }] : [],
  ];
  const current = options.find((option) => option.value === props.value) ?? options[0];
  return (
    <div className="service-tier-control">
      <div className="service-tier-heading">
        <span>速度</span>
        <span>{serviceTierName(props.value ?? props.defaultTier, props.tiers)}</span>
      </div>
      <div className="service-tier-options" role="radiogroup" aria-label="速度档位" aria-describedby={noteId}>
        {options.map((option) => (
          <button
            key={option.value ?? "follow"}
            type="button"
            role="radio"
            aria-checked={option === current}
            className={`service-tier-option${option.value === props.value && unknownTier ? " service-tier-option-unknown" : ""}`}
            title={option.description ? `${option.name} · ${option.description}` : option.name}
            disabled={props.loading}
            onClick={() => props.onChange(option.value)}
          >
            {option.name}
          </button>
        ))}
      </div>
      <div id={noteId} className="model-settings-note">
        {props.loading ? "正在加载速度档位…"
          : unknownTier ? "已保存的速度档位当前模型不支持，请重新选择。"
          : `${current.description || current.name} · 下次发送时生效`}
      </div>
    </div>
  );
}
