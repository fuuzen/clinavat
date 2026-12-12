import type { AgentEngine } from "../engines";
import type { AgentModel, SessionTokenUsage } from "../types";

export interface MascotContextUsage {
  tokens: number;
  window: number;
}

/** Semantic runtime states exposed to beautification plugins. */
export type MascotState = "idle" | "thinking" | "sleeping";

/** Built-in motion presets a plugin state can request. */
export type MascotMotion = "float" | "thinking" | "sleeping";

/** Ambient visual badge/overlay paired with a mascot state. */
export type MascotEffect = "none" | "dots" | "zzz";

/** Per-state action & presentation override returned by a plugin. */
export interface MascotStateConfig {
  /** Optional state-specific image; falls back to the character's default imageUrl. */
  imageUrl?: string;
  /** Short status badge shown on the dock (e.g. "思考中", "后台挂机中"). */
  statusLabel?: string;
  /** Speech/thought line for this state. */
  line: string;
  /** Motion curve applied to the mascot figure. */
  motion?: MascotMotion;
  /** Ambient overlay effect ("dots" while thinking, "zzz" while sleeping). */
  effect?: MascotEffect;
}

/**
 * Full model and conversation metadata handed to beautification plugins whenever
 * the user switches models, changes slots/engines, or updates conversation state.
 */
export interface ModelMascotContext {
  engine: AgentEngine;
  engineLabel: string;
  /** True when the model comes from a user-configured custom API (e.g. Pi). */
  isUserApi: boolean;
  /** Effective model identifier (selected model > user default > catalog default). */
  modelId: string | null;
  /** Effective human-readable model name. */
  modelName: string | null;
  modelDescription?: string;
  /** Complete catalog entry for the active model when available. */
  model: AgentModel | null;
  reasoningEffort: string | null;
  serviceTier: string | null;
  slotLabel?: string | null;
  isNewConversation: boolean;
  /** Current semantic state derived from active turn and background jobs. */
  state: MascotState;
  isWorking: boolean;
  hasBackgroundTasks: boolean;
  backgroundTaskCount: number;
  contextUsage?: MascotContextUsage;
  sessionUsage?: SessionTokenUsage | null;
}

export interface MascotPresentation {
  characterId: string;
  name: string;
  title: string;
  imageUrl: string;
  accentColor: string;
  idleGreeting: string;
  workingLine: string;
  clickLines: readonly string[];
  /** Active state resolved by the plugin (defaults to context.state). */
  state?: MascotState;
  /** State-specific action/motion/effect/copy map (idle / thinking / sleeping). */
  states?: Partial<Record<MascotState, MascotStateConfig>>;
  /** Visual rendering preset: detailed chibi illustration or minimal sticker style. */
  styleVariant?: "illustration" | "sticker";
  easterEgg?: boolean;
  matchedBy?: string;
}

export interface MascotCharacterPreview {
  id: string;
  name: string;
  title: string;
  imageUrl: string;
  accentColor: string;
  easterEgg?: boolean;
}

export interface BeautificationPlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  builtin?: boolean;
  defaultEnabled?: boolean;
  previewCharacters?: readonly MascotCharacterPreview[];
  resolveMascot(context: ModelMascotContext): MascotPresentation | null;
}

export interface CustomMascotRule {
  /** Regular expression matched against modelId / modelName. */
  pattern: string;
  flags?: string;
  engine?: AgentEngine;
  mascot: Omit<MascotPresentation, "matchedBy">;
}

/** Declarative JSON manifest users can import to extend beautification mascots. */
export interface CustomBeautificationPluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  rules: CustomMascotRule[];
  fallback?: Omit<MascotPresentation, "matchedBy">;
}
