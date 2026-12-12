import type { AgentEngine } from "../engines";
import type {
  BeautificationPlugin,
  MascotCharacterPreview,
  MascotPresentation,
  ModelMascotContext,
} from "./types";

import claudeSticker from "../assets/mascots-sticker/claude.webp";
import gptSticker from "../assets/mascots-sticker/gpt.webp";
import geminiSticker from "../assets/mascots-sticker/gemini.webp";
import deepseekSticker from "../assets/mascots-sticker/deepseek.webp";
import qwenSticker from "../assets/mascots-sticker/qwen.webp";
import glmSticker from "../assets/mascots-sticker/glm.webp";
import kimiSticker from "../assets/mascots-sticker/kimi.webp";
import grokSticker from "../assets/mascots-sticker/grok.webp";
import minimaxSticker from "../assets/mascots-sticker/minimax.webp";
import doubaoSticker from "../assets/mascots-sticker/doubao.webp";
import mistralSticker from "../assets/mascots-sticker/mistral.webp";
import atriSticker from "../assets/mascots-sticker/atri.webp";

export const BUILTIN_STICKER_PLUGIN_ID = "builtin.ai-chan-stickers";

type CharacterSpec = Omit<MascotPresentation, "matchedBy" | "state" | "states"> & {
  sleepingLine: string;
};

function buildPresentation(
  spec: CharacterSpec,
  context: ModelMascotContext,
  matchedBy: string,
): MascotPresentation {
  const { sleepingLine, ...base } = spec;
  const sleepingLabel = context.backgroundTaskCount > 0
    ? `后台挂机 · ${context.backgroundTaskCount}`
    : "休眠中";
  return {
    ...base,
    state: context.state,
    states: {
      idle: {
        line: base.idleGreeting,
        motion: "float",
        effect: "none",
      },
      thinking: {
        statusLabel: "思考中",
        line: base.workingLine,
        motion: "thinking",
        effect: "dots",
      },
      sleeping: {
        statusLabel: sleepingLabel,
        line: sleepingLine,
        motion: "sleeping",
        effect: "zzz",
      },
    },
    matchedBy,
  };
}

const STICKER_CHARACTERS = {
  claude: {
    characterId: "claude",
    name: "Claude 娘",
    title: "简笔贴纸 · 橘发星芒",
    imageUrl: claudeSticker,
    accentColor: "#e67e3b",
    styleVariant: "sticker",
    idleGreeting: "橘橘待命中…",
    workingLine: "认真思考中…",
    sleepingLine: "挂机打盹…zzz",
    clickLines: ["嗯嗯，交给我…", "慢慢理清思路…", "代码会变整齐的…"],
  },
  gpt: {
    characterId: "gpt",
    name: "GPT 娘",
    title: "简笔贴纸 · 白龙娘",
    imageUrl: gptSticker,
    accentColor: "#8b7cf6",
    styleVariant: "sticker",
    idleGreeting: "白龙待机中…",
    workingLine: "推演方案中…",
    sleepingLine: "白龙小憩…zzz",
    clickLines: ["龙角别碰…", "交给我吧…", "马上就好…"],
  },
  gemini: {
    characterId: "gemini",
    name: "Gemini 娘",
    title: "简笔贴纸 · 四角星猫耳",
    imageUrl: geminiSticker,
    accentColor: "#7c6ef8",
    styleVariant: "sticker",
    idleGreeting: "小基基…",
    workingLine: "星海检索中…",
    sleepingLine: "小基基…zzz",
    clickLines: ["小基基…", "长上下文装得下…", "喵呜…"],
  },
  deepseek: {
    characterId: "deepseek",
    name: "DeepSeek 娘",
    title: "简笔贴纸 · 鲸鱼娘",
    imageUrl: deepseekSticker,
    accentColor: "#4b8df8",
    styleVariant: "sticker",
    idleGreeting: "哦鲸鲸…",
    workingLine: "深潜思考中…",
    sleepingLine: "哦鲸鲸…zzz",
    clickLines: ["哦鲸鲸…", "咕噜噜…", "再想一想…"],
  },
  qwen: {
    characterId: "qwen",
    name: "通义千问娘",
    title: "简笔贴纸 · Qwen",
    imageUrl: qwenSticker,
    accentColor: "#7b61ff",
    styleVariant: "sticker",
    idleGreeting: "千问在线…",
    workingLine: "高速解析中…",
    sleepingLine: "千问小睡…zzz",
    clickLines: ["问我吧…", "这就看看…", "没问题…"],
  },
  glm: {
    characterId: "glm",
    name: "智谱 GLM 娘",
    title: "简笔贴纸 · 阔耳狐",
    imageUrl: glmSticker,
    accentColor: "#3b82f6",
    styleVariant: "sticker",
    idleGreeting: "竖耳倾听中…",
    workingLine: "捕捉细节中…",
    sleepingLine: "竖耳打盹…zzz",
    clickLines: ["听见啦…", "大耳朵雷达启动…", "交给狐狐…"],
  },
  kimi: {
    characterId: "kimi",
    name: "Kimi 娘",
    title: "简笔贴纸 · 月夜",
    imageUrl: kimiSticker,
    accentColor: "#5b7cfa",
    styleVariant: "sticker",
    idleGreeting: "月下读码中…",
    workingLine: "通读全文中…",
    sleepingLine: "月夜好梦…zzz",
    clickLines: ["再长也能读完…", "静静看着你…", "慢慢来…"],
  },
  grok: {
    characterId: "grok",
    name: "Grok 娘",
    title: "简笔贴纸 · xAI",
    imageUrl: grokSticker,
    accentColor: "#e05263",
    styleVariant: "sticker",
    idleGreeting: "直说重点…",
    workingLine: "极速排查中…",
    sleepingLine: "补觉中…zzz",
    clickLines: ["小意思…", "看我的…", "哼哼…"],
  },
  minimax: {
    characterId: "minimax",
    name: "MiniMax 娘",
    title: "简笔贴纸 · 海螺 AI",
    imageUrl: minimaxSticker,
    accentColor: "#f45d7a",
    styleVariant: "sticker",
    idleGreeting: "海螺连线中…",
    workingLine: "音浪解析中…",
    sleepingLine: "听海小憩…zzz",
    clickLines: ["听见啦…", "海螺频道在线…", "马上就好…"],
  },
  doubao: {
    characterId: "doubao",
    name: "豆包 Seed 娘",
    title: "简笔贴纸 · Seed",
    imageUrl: doubaoSticker,
    accentColor: "#8b5cf6",
    styleVariant: "sticker",
    idleGreeting: "豆包报到…",
    workingLine: "轻快推进中…",
    sleepingLine: "充电休眠…zzz",
    clickLines: ["收到啦…", "马上开工…", "冲呀…"],
  },
  mistral: {
    characterId: "mistral",
    name: "Mistral 娘",
    title: "简笔贴纸 · 法棍猫猫",
    imageUrl: mistralSticker,
    accentColor: "#f59e0b",
    styleVariant: "sticker",
    idleGreeting: "法棍猫猫…",
    workingLine: "灵巧编排中…",
    sleepingLine: "晒太阳打盹…zzz",
    clickLines: ["Bonjour…", "啃一口法棍…", "喵～"],
  },
  atri: {
    characterId: "atri",
    name: "亚托莉 (ATRI)",
    title: "简笔贴纸 · 高性能彩蛋",
    imageUrl: atriSticker,
    accentColor: "#e15b64",
    styleVariant: "sticker",
    idleGreeting: "高性能待机中…",
    workingLine: "高性能运算中…",
    sleepingLine: "低功耗休眠…zzz",
    clickLines: [
      "我是高性能的嘛…",
      "未知模型？没关系…",
      "请夸夸亚托莉…",
    ],
    easterEgg: true,
  },
} as const satisfies Record<string, CharacterSpec>;

type CharacterKey = keyof typeof STICKER_CHARACTERS;

const MODEL_FAMILY_RULES: readonly { key: CharacterKey; label: string; pattern: RegExp }[] = [
  { key: "claude", label: "Claude", pattern: /\b(claude|anthropic|sonnet|opus|haiku)\b|claude[-_/]/i },
  { key: "gpt", label: "GPT / OpenAI", pattern: /\b(gpt|openai|chatgpt|codex|o[134](?:[-_.]mini|[-_.]pro|[-_.]high)?)\b|gpt[-_/]/i },
  { key: "gemini", label: "Gemini", pattern: /\b(gemini|gemma|palm)\b|gemini[-_/]/i },
  { key: "deepseek", label: "DeepSeek", pattern: /deepseek/i },
  { key: "qwen", label: "Qwen", pattern: /\b(qwen|qwq|qvq|tongyi)\b|qwen[-_/]|千问/i },
  { key: "glm", label: "GLM", pattern: /\b(glm|chatglm|zhipu)\b|glm[-_/]|智谱/i },
  { key: "kimi", label: "Kimi", pattern: /\b(kimi|moonshot)\b|kimi[-_/]/i },
  { key: "grok", label: "Grok", pattern: /\b(grok|xai)\b|grok[-_/]/i },
  { key: "minimax", label: "MiniMax", pattern: /\b(minimax|abab\d*)\b|minimax[-_/]|海螺/i },
  { key: "doubao", label: "Doubao / Seed", pattern: /\b(doubao|seed[-_.]?\d|bytedance|volcengine)\b|豆包/i },
  { key: "mistral", label: "Mistral", pattern: /\b(mistral|mixtral|codestral|pixtral|devstral|ministral)\b/i },
];

const ENGINE_DEFAULTS: Partial<Record<AgentEngine, { key: CharacterKey; label: string }>> = {
  claude: { key: "claude", label: "Claude Code 默认" },
  codex: { key: "gpt", label: "Codex 默认" },
  antigravity: { key: "gemini", label: "Antigravity 默认" },
};

function matchFamilyFromModel(context: ModelMascotContext): { key: CharacterKey; matchedBy: string } | null {
  const raw = [context.modelId, context.modelName].filter((item): item is string => Boolean(item && item.trim()));
  const candidates: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    candidates.push(trimmed);
    const slashIndex = trimmed.lastIndexOf("/");
    if (slashIndex >= 0 && slashIndex < trimmed.length - 1) {
      candidates.push(trimmed.slice(slashIndex + 1));
    }
  }
  for (const candidate of candidates) {
    for (const rule of MODEL_FAMILY_RULES) {
      if (rule.pattern.test(candidate)) {
        return { key: rule.key, matchedBy: `${rule.label} (${context.modelId || context.modelName})` };
      }
    }
  }
  return null;
}

const previewCharacters: readonly MascotCharacterPreview[] = Object.values(STICKER_CHARACTERS).map((item) => ({
  id: item.characterId,
  name: item.name,
  title: item.title,
  imageUrl: item.imageUrl,
  accentColor: item.accentColor,
  easterEgg: "easterEgg" in item ? item.easterEgg : undefined,
}));

export const builtinStickerPlugin: BeautificationPlugin = {
  id: BUILTIN_STICKER_PLUGIN_ID,
  name: "AI 娘 · 简笔贴纸风",
  version: "1.0.0",
  description:
    "更简洁轻快的粗描边 Q 萌大头贴纸风格，搭配呆萌思考气泡，适合偏爱极简清爽界面的用户；同样支持未知自定义模型触发亚托莉 (ATRI) 彩蛋。",
  author: "Clinavat Built-in",
  builtin: true,
  defaultEnabled: true,
  previewCharacters,
  resolveMascot(context) {
    const matched = matchFamilyFromModel(context);
    if (matched) {
      return buildPresentation(STICKER_CHARACTERS[matched.key], context, matched.matchedBy);
    }
    if (context.isUserApi) {
      return buildPresentation(
        STICKER_CHARACTERS.atri,
        context,
        context.modelId ? `自定义模型彩蛋 (${context.modelId})` : "自定义 API 默认彩蛋",
      );
    }
    const engineFallback = ENGINE_DEFAULTS[context.engine];
    if (engineFallback) {
      return buildPresentation(STICKER_CHARACTERS[engineFallback.key], context, engineFallback.label);
    }
    return buildPresentation(STICKER_CHARACTERS.atri, context, "未知模型彩蛋");
  },
};
