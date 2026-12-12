export { builtinAiChanPlugin, BUILTIN_AI_CHAN_PLUGIN_ID } from "./builtinAiChanPlugin";
export { builtinStickerPlugin, BUILTIN_STICKER_PLUGIN_ID } from "./builtinStickerPlugin";
export { parseCustomManifest, compileCustomPlugin } from "./customManifest";
export {
  importCustomBeautificationPlugin,
  listBeautificationPlugins,
  registerBeautificationPlugin,
  removeCustomBeautificationPlugin,
  resolveMascotFromPlugins,
  setBeautificationPluginEnabled,
  useBeautificationPlugins,
  useResolvedMascot,
  type RegisteredPluginEntry,
} from "./registry";
export type {
  BeautificationPlugin,
  CustomBeautificationPluginManifest,
  CustomMascotRule,
  MascotCharacterPreview,
  MascotContextUsage,
  MascotEffect,
  MascotMotion,
  MascotPresentation,
  MascotState,
  MascotStateConfig,
  ModelMascotContext,
} from "./types";
