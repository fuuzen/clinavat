import { agentEngines, type AgentEngine } from "../engines";
import type {
  BeautificationPlugin,
  CustomBeautificationPluginManifest,
  CustomMascotRule,
  MascotCharacterPreview,
  MascotEffect,
  MascotMotion,
  MascotPresentation,
  MascotState,
  MascotStateConfig,
} from "./types";

const SAFE_IMAGE_PROTOCOLS = new Set(["https:", "http:"]);
const VALID_STATES: readonly MascotState[] = ["idle", "thinking", "sleeping"];
const VALID_MOTIONS = new Set<MascotMotion>(["float", "thinking", "sleeping"]);
const VALID_EFFECTS = new Set<MascotEffect>(["none", "dots", "zzz"]);

function isSafeImageUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("data:image/")) return true;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  try {
    const parsed = new URL(trimmed);
    return SAFE_IMAGE_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

function validateMascot(raw: unknown, label: string): Omit<MascotPresentation, "matchedBy"> {
  if (!raw || typeof raw !== "object") throw new Error(`${label} 缺少 mascot 配置`);
  const record = raw as Record<string, unknown>;
  const characterId = typeof record.characterId === "string" ? record.characterId.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const title = typeof record.title === "string" ? record.title.trim() : "";
  const imageUrl = typeof record.imageUrl === "string" ? record.imageUrl.trim() : "";
  const accentColor = typeof record.accentColor === "string" && record.accentColor.trim()
    ? record.accentColor.trim()
    : "#7c6ef8";
  const idleGreeting = typeof record.idleGreeting === "string" && record.idleGreeting.trim()
    ? record.idleGreeting.trim()
    : "随时待命中～";
  const workingLine = typeof record.workingLine === "string" && record.workingLine.trim()
    ? record.workingLine.trim()
    : "正在努力处理任务…";
  const clickLines = Array.isArray(record.clickLines)
    ? record.clickLines.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];

  if (!characterId) throw new Error(`${label} 缺少 characterId`);
  if (!name) throw new Error(`${label} 缺少 name`);
  if (!isSafeImageUrl(imageUrl)) throw new Error(`${label} 的 imageUrl 不合法（仅支持 http/https、data:image/ 或站内路径）`);

  let states: Partial<Record<MascotState, MascotStateConfig>> | undefined;
  if (record.states && typeof record.states === "object") {
    const rawStates = record.states as Record<string, unknown>;
    const parsedStates: Partial<Record<MascotState, MascotStateConfig>> = {};
    for (const key of VALID_STATES) {
      const entry = rawStates[key];
      if (!entry || typeof entry !== "object") continue;
      const stateRecord = entry as Record<string, unknown>;
      const line = typeof stateRecord.line === "string" && stateRecord.line.trim()
        ? stateRecord.line.trim()
        : key === "thinking" ? workingLine : key === "sleeping" ? "后台任务运行中，小憩片刻…" : idleGreeting;
      const stateImage = typeof stateRecord.imageUrl === "string" && stateRecord.imageUrl.trim()
        ? stateRecord.imageUrl.trim()
        : undefined;
      if (stateImage && !isSafeImageUrl(stateImage)) {
        throw new Error(`${label}.states.${key} 的 imageUrl 不合法`);
      }
      const motion = typeof stateRecord.motion === "string" && VALID_MOTIONS.has(stateRecord.motion as MascotMotion)
        ? (stateRecord.motion as MascotMotion)
        : undefined;
      const effect = typeof stateRecord.effect === "string" && VALID_EFFECTS.has(stateRecord.effect as MascotEffect)
        ? (stateRecord.effect as MascotEffect)
        : undefined;
      const statusLabel = typeof stateRecord.statusLabel === "string" && stateRecord.statusLabel.trim()
        ? stateRecord.statusLabel.trim()
        : undefined;
      parsedStates[key] = { imageUrl: stateImage, statusLabel, line, motion, effect };
    }
    if (Object.keys(parsedStates).length > 0) states = parsedStates;
  }

  return {
    characterId,
    name,
    title: title || name,
    imageUrl,
    accentColor,
    idleGreeting,
    workingLine,
    clickLines: clickLines.length ? clickLines : [idleGreeting],
    states,
    easterEgg: Boolean(record.easterEgg),
  };
}

export function parseCustomManifest(raw: unknown): CustomBeautificationPluginManifest {
  if (!raw || typeof raw !== "object") throw new Error("插件配置必须是一个 JSON 对象");
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const version = typeof record.version === "string" && record.version.trim() ? record.version.trim() : "1.0.0";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  const author = typeof record.author === "string" && record.author.trim() ? record.author.trim() : undefined;

  if (!id || id.startsWith("builtin.")) throw new Error("插件 id 不能为空且不能以 builtin. 开头");
  if (!name) throw new Error("插件名称 name 不能为空");
  if (!Array.isArray(record.rules) || record.rules.length === 0) {
    throw new Error("插件至少需要包含一条 rules 匹配规则");
  }

  const rules: CustomMascotRule[] = record.rules.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error(`rules[${index}] 格式无效`);
    const entry = item as Record<string, unknown>;
    const pattern = typeof entry.pattern === "string" ? entry.pattern.trim() : "";
    const flags = typeof entry.flags === "string" ? entry.flags.trim() : "i";
    if (!pattern) throw new Error(`rules[${index}] 缺少 pattern`);
    try {
      new RegExp(pattern, flags);
    } catch {
      throw new Error(`rules[${index}] 的正则表达式无效`);
    }
    let engine: AgentEngine | undefined;
    if (entry.engine !== undefined) {
      if (typeof entry.engine !== "string" || !(agentEngines as readonly string[]).includes(entry.engine)) {
        throw new Error(`rules[${index}] 的 engine 无效`);
      }
      engine = entry.engine as AgentEngine;
    }
    return {
      pattern,
      flags,
      engine,
      mascot: validateMascot(entry.mascot, `rules[${index}]`),
    };
  });

  const fallback = record.fallback !== undefined ? validateMascot(record.fallback, "fallback") : undefined;

  return { id, name, version, description, author, rules, fallback };
}

export function compileCustomPlugin(manifest: CustomBeautificationPluginManifest): BeautificationPlugin {
  const compiledRules = manifest.rules.map((rule) => ({
    regex: new RegExp(rule.pattern, rule.flags || "i"),
    engine: rule.engine,
    mascot: rule.mascot,
  }));

  const seen = new Set<string>();
  const previewCharacters: MascotCharacterPreview[] = [];
  for (const candidate of [...manifest.rules.map((item) => item.mascot), ...(manifest.fallback ? [manifest.fallback] : [])]) {
    if (seen.has(candidate.characterId)) continue;
    seen.add(candidate.characterId);
    previewCharacters.push({
      id: candidate.characterId,
      name: candidate.name,
      title: candidate.title,
      imageUrl: candidate.imageUrl,
      accentColor: candidate.accentColor,
      easterEgg: candidate.easterEgg,
    });
  }

  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description || "用户自定义美化插件",
    author: manifest.author || "自定义导入",
    builtin: false,
    defaultEnabled: true,
    previewCharacters,
    resolveMascot(context) {
      const target = `${context.modelId ?? ""} ${context.modelName ?? ""}`.trim();
      for (const rule of compiledRules) {
        if (rule.engine && rule.engine !== context.engine) continue;
        if (target && rule.regex.test(target)) {
          return {
            ...rule.mascot,
            state: context.state,
            matchedBy: `${manifest.name} (${context.modelId || context.modelName})`,
          };
        }
      }
      if (manifest.fallback) {
        return {
          ...manifest.fallback,
          state: context.state,
          matchedBy: `${manifest.name} (默认形象)`,
        };
      }
      return null;
    },
  };
}
