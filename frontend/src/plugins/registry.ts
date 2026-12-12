import { useCallback, useEffect, useMemo, useState } from "react";
import { BUILTIN_AI_CHAN_PLUGIN_ID, builtinAiChanPlugin } from "./builtinAiChanPlugin";
import { BUILTIN_STICKER_PLUGIN_ID, builtinStickerPlugin } from "./builtinStickerPlugin";
import { compileCustomPlugin, parseCustomManifest } from "./customManifest";
import type {
  BeautificationPlugin,
  CustomBeautificationPluginManifest,
  MascotPresentation,
  ModelMascotContext,
} from "./types";

const STORAGE_KEY = "clinavat.beautification.plugins.v1";

interface PersistedPluginState {
  enabledById: Record<string, boolean>;
  customManifests: CustomBeautificationPluginManifest[];
}

export interface RegisteredPluginEntry {
  plugin: BeautificationPlugin;
  enabled: boolean;
  custom: boolean;
}

const BUILTIN_STYLE_PLUGIN_IDS = new Set([BUILTIN_AI_CHAN_PLUGIN_ID, BUILTIN_STICKER_PLUGIN_ID]);

const runtimePlugins = new Map<string, BeautificationPlugin>([
  [builtinStickerPlugin.id, builtinStickerPlugin],
  [builtinAiChanPlugin.id, builtinAiChanPlugin],
]);

let cachedState: PersistedPluginState | null = null;
const listeners = new Set<() => void>();

function readStorage(): PersistedPluginState {
  if (typeof window === "undefined") {
    return { enabledById: {}, customManifests: [] };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { enabledById: {}, customManifests: [] };
    const parsed = JSON.parse(raw) as Partial<PersistedPluginState>;
    const enabledById: Record<string, boolean> = {};
    if (parsed.enabledById && typeof parsed.enabledById === "object") {
      for (const [key, value] of Object.entries(parsed.enabledById)) {
        if (typeof value === "boolean") enabledById[key] = value;
      }
    }
    const customManifests: CustomBeautificationPluginManifest[] = [];
    if (Array.isArray(parsed.customManifests)) {
      for (const item of parsed.customManifests) {
        try {
          customManifests.push(parseCustomManifest(item));
        } catch {
          // Ignore corrupted entries persisted in storage.
        }
      }
    }
    return { enabledById, customManifests };
  } catch {
    return { enabledById: {}, customManifests: [] };
  }
}

function getState(): PersistedPluginState {
  if (!cachedState) cachedState = readStorage();
  return cachedState;
}

function emitChange() {
  listeners.forEach((listener) => listener());
}

function saveState(next: PersistedPluginState) {
  cachedState = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage may be unavailable in restricted contexts; keep in-memory state.
    }
  }
  emitChange();
}

function isEnabledFor(plugin: BeautificationPlugin, state: PersistedPluginState): boolean {
  if (Object.prototype.hasOwnProperty.call(state.enabledById, plugin.id)) {
    return state.enabledById[plugin.id];
  }
  return plugin.defaultEnabled ?? true;
}

/** Registers an external or extension-provided beautification plugin at runtime. */
export function registerBeautificationPlugin(plugin: BeautificationPlugin): () => void {
  runtimePlugins.set(plugin.id, plugin);
  emitChange();
  return () => {
    if (runtimePlugins.get(plugin.id) === plugin) {
      runtimePlugins.delete(plugin.id);
      emitChange();
    }
  };
}

export function listBeautificationPlugins(): RegisteredPluginEntry[] {
  const state = getState();
  const customEntries: RegisteredPluginEntry[] = [];
  for (const manifest of state.customManifests) {
    try {
      const plugin = compileCustomPlugin(manifest);
      customEntries.push({
        plugin,
        enabled: isEnabledFor(plugin, state),
        custom: true,
      });
    } catch {
      // Skip invalid custom manifests.
    }
  }

  // Custom plugins evaluate before built-in ones so user overrides take precedence.
  const runtimeEntries: RegisteredPluginEntry[] = Array.from(runtimePlugins.values()).map((plugin) => ({
    plugin,
    enabled: isEnabledFor(plugin, state),
    custom: false,
  }));

  return [...customEntries, ...runtimeEntries];
}

export function setBeautificationPluginEnabled(pluginId: string, enabled: boolean) {
  const state = getState();
  const nextEnabled: Record<string, boolean> = {
    ...state.enabledById,
    [pluginId]: enabled,
  };
  // Enabling one built-in style pack switches off sibling built-in style packs for one-click theme switching.
  if (enabled && BUILTIN_STYLE_PLUGIN_IDS.has(pluginId)) {
    for (const siblingId of BUILTIN_STYLE_PLUGIN_IDS) {
      if (siblingId !== pluginId) nextEnabled[siblingId] = false;
    }
  }
  saveState({
    ...state,
    enabledById: nextEnabled,
  });
}

export function importCustomBeautificationPlugin(rawJson: string): CustomBeautificationPluginManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("JSON 格式解析失败，请检查语法");
  }
  const manifest = parseCustomManifest(parsed);
  // Validate compilation before persisting.
  compileCustomPlugin(manifest);

  const state = getState();
  const others = state.customManifests.filter((item) => item.id !== manifest.id);
  saveState({
    enabledById: {
      ...state.enabledById,
      [manifest.id]: true,
    },
    customManifests: [manifest, ...others],
  });
  return manifest;
}

export function removeCustomBeautificationPlugin(pluginId: string) {
  const state = getState();
  const nextEnabled = { ...state.enabledById };
  delete nextEnabled[pluginId];
  saveState({
    enabledById: nextEnabled,
    customManifests: state.customManifests.filter((item) => item.id !== pluginId),
  });
}

export function resolveMascotFromPlugins(context: ModelMascotContext | null): {
  mascot: MascotPresentation;
  plugin: BeautificationPlugin;
} | null {
  if (!context) return null;
  for (const entry of listBeautificationPlugins()) {
    if (!entry.enabled) continue;
    try {
      const resolved = entry.plugin.resolveMascot(context);
      if (resolved) return { mascot: resolved, plugin: entry.plugin };
    } catch {
      // Isolate faulty plugin implementations so the chat workspace remains usable.
    }
  }
  return null;
}

function usePluginRegistryVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((value) => value + 1);
    listeners.add(bump);
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) {
        cachedState = readStorage();
        bump();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(bump);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return version;
}

export function useBeautificationPlugins() {
  const version = usePluginRegistryVersion();
  const plugins = useMemo(() => {
    void version;
    return listBeautificationPlugins();
  }, [version]);

  const setEnabled = useCallback((pluginId: string, enabled: boolean) => {
    setBeautificationPluginEnabled(pluginId, enabled);
  }, []);

  const importManifest = useCallback((rawJson: string) => importCustomBeautificationPlugin(rawJson), []);
  const removeCustom = useCallback((pluginId: string) => removeCustomBeautificationPlugin(pluginId), []);

  return { plugins, setEnabled, importManifest, removeCustom };
}

export function useResolvedMascot(context: ModelMascotContext | null) {
  const version = usePluginRegistryVersion();
  return useMemo(() => {
    void version;
    return resolveMascotFromPlugins(context);
  }, [version, context]);
}
