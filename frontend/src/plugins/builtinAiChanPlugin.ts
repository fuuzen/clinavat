import type { AgentEngine } from "../engines";
import type {
  BeautificationPlugin,
  MascotCharacterPreview,
  MascotPresentation,
  ModelMascotContext,
} from "./types";

import claudeImg from "../assets/mascots/claude.webp";
import gptImg from "../assets/mascots/gpt.webp";
import geminiImg from "../assets/mascots/gemini.webp";
import deepseekImg from "../assets/mascots/deepseek.webp";
import qwenImg from "../assets/mascots/qwen.webp";
import glmImg from "../assets/mascots/glm.webp";
import kimiImg from "../assets/mascots/kimi.webp";
import grokImg from "../assets/mascots/grok.webp";
import minimaxImg from "../assets/mascots/minimax.webp";
import doubaoImg from "../assets/mascots/doubao.webp";
import mistralImg from "../assets/mascots/mistral.webp";
import atriImg from "../assets/mascots/atri.webp";

export const BUILTIN_AI_CHAN_PLUGIN_ID = "builtin.ai-chan-mascots";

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

const CHARACTERS = {
  claude: {
    characterId: "claude",
    name: "Claude 娘",
    title: "Anthropic · 橘发星芒少女",
    imageUrl: claudeImg,
    accentColor: "#e67e3b",
    idleGreeting: "今天也一起把代码打磨得清晰优雅吧～",
    workingLine: "正在认真梳理上下文与改动方案…",
    sleepingLine: "后台任务正在稳步推进，先泡杯红茶小憩一会儿…",
    clickLines: [
      "有复杂问题尽管交给我，我们一步步拆解！",
      "写代码前先理清边界条件，心情都会变好呢～",
      "需要我帮你审阅这一段改动吗？",
    ],
  },
  gpt: {
    characterId: "gpt",
    name: "GPT 娘",
    title: "OpenAI · 白龙娘",
    imageUrl: gptImg,
    accentColor: "#8b7cf6",
    idleGreeting: "白龙娘待命中，随时可以开启新任务！",
    workingLine: "正在推演代码实现与验证路径…",
    sleepingLine: "后台作业交给分身盯着，白龙娘先打个盹…",
    clickLines: [
      "无论是架构设计还是快速修 Bug，都在行哦～",
      "呼呼，龙角可不能随便摸的！",
      "准备好一起把想法变成现实了吗？",
    ],
  },
  gemini: {
    characterId: "gemini",
    name: "Gemini 娘",
    title: "Google · 四角星猫耳",
    imageUrl: geminiImg,
    accentColor: "#7c6ef8",
    idleGreeting: "星光与灵感已就位，今天想探索什么呢？",
    workingLine: "正在长上下文星海里检索线索…",
    sleepingLine: "后台任务挂在星海里啦，蜷起来打个猫盹喵…",
    clickLines: [
      "超大上下文窗口，装下整个仓库也没问题！",
      "四角星闪闪发光，灵感来了喵～",
      "要不要顺手看看关联模块的设计？",
    ],
  },
  deepseek: {
    characterId: "deepseek",
    name: "DeepSeek 娘",
    title: "DeepSeek · 鲸鱼娘",
    imageUrl: deepseekImg,
    accentColor: "#4b8df8",
    idleGreeting: "深潜思考模式就绪，一起潜入问题核心吧。",
    workingLine: "正在深度推理中，请稍候片刻…",
    sleepingLine: "后台任务深潜运行中，小鲸鱼先浮在水面打盹…",
    clickLines: [
      "咕噜噜……正在把复杂逻辑一层层理顺！",
      "再绕的算法题，深潜一下总能找到突破口。",
      "小鲸鱼陪你一起写代码～",
    ],
  },
  qwen: {
    characterId: "qwen",
    name: "通义千问娘",
    title: "Qwen · 星辰学院少女",
    imageUrl: qwenImg,
    accentColor: "#7b61ff",
    idleGreeting: "千问娘上线啦，随时为你答疑与编码！",
    workingLine: "正在高速分析代码与文档…",
    sleepingLine: "后台任务已排好队，趁间隙小睡片刻…",
    clickLines: [
      "中英文代码与注释都能顺畅切换哦！",
      "遇到棘手报错？发给我一起看看吧～",
      "今天的开发进度也会很顺利的！",
    ],
  },
  glm: {
    characterId: "glm",
    name: "智谱 GLM 娘",
    title: "Zhipu · 阔耳狐娘",
    imageUrl: glmImg,
    accentColor: "#3b82f6",
    idleGreeting: "大耳朵已经竖起来啦，快告诉我新需求！",
    workingLine: "正在灵敏捕捉细节与依赖关系…",
    sleepingLine: "虽然闭上眼睛打盹，大耳朵还在听后台动静哦…",
    clickLines: [
      "任何细小的报错信息都逃不过我的耳朵！",
      "元气满满，今天也一起加油吧！",
      "摸摸狐耳可以提升写代码的灵感哦～",
    ],
  },
  kimi: {
    characterId: "kimi",
    name: "Kimi 娘",
    title: "Moonshot · 月夜少女",
    imageUrl: kimiImg,
    accentColor: "#5b7cfa",
    idleGreeting: "月色正好，把长长的资料和代码都交给我吧。",
    workingLine: "正在静心通读全文与调用链…",
    sleepingLine: "月夜静谧，等后台任务完成再叫醒我…",
    clickLines: [
      "再长的文件和日志也能耐心读完哦。",
      "安静地把每一处细节核对清楚～",
      "有需要总结或梳理的文档尽管发过来。",
    ],
  },
  grok: {
    characterId: "grok",
    name: "Grok 娘",
    title: "xAI · 金发吸血鬼",
    imageUrl: grokImg,
    accentColor: "#e05263",
    idleGreeting: "哟，准备好来点直截了当的解法了吗？",
    workingLine: "正在直击要害、高速排查中…",
    sleepingLine: "后台任务跑完前先回棺材里补个觉…",
    clickLines: [
      "废话少说，直接看核心问题！",
      "这种小 Bug，分分钟帮你搞定。",
      "嘿嘿，代码风格够酷才配得上我嘛。",
    ],
  },
  minimax: {
    characterId: "minimax",
    name: "MiniMax 娘",
    title: "MiniMax · 海螺 AI",
    imageUrl: minimaxImg,
    accentColor: "#f45d7a",
    idleGreeting: "海螺频道已接通，今天想一起创作什么？",
    workingLine: "正在高速合成灵感与代码方案…",
    sleepingLine: "耳机切到轻音乐，边听海浪边等后台任务…",
    clickLines: [
      "戴上耳机，把你的需求讲给我听吧！",
      "多模态与编码灵感同步在线～",
      "音浪全开，效率拉满！",
    ],
  },
  doubao: {
    characterId: "doubao",
    name: "豆包 Seed 娘",
    title: "ByteDance · 紫发高马尾",
    imageUrl: doubaoImg,
    accentColor: "#8b5cf6",
    idleGreeting: "嗨！豆包 Seed 娘报到，马上开工！",
    workingLine: "正在敏捷推进当前任务…",
    sleepingLine: "后台任务自动执行中，先充会儿电…",
    clickLines: [
      "轻快高效，把繁琐步骤一次理清！",
      "随时可以切换思路，我跟得上你的节奏～",
      "紫发高马尾，今天也是干劲十足！",
    ],
  },
  mistral: {
    characterId: "mistral",
    name: "Mistral 娘",
    title: "Mistral · 法棍猫猫",
    imageUrl: mistralImg,
    accentColor: "#f59e0b",
    idleGreeting: "Bonjour！带上法棍，一起轻松写代码喵～",
    workingLine: "正在灵巧编排代码片段…",
    sleepingLine: "抱着暖烘烘的法棍晒太阳打盹喵…",
    clickLines: [
      "法棍配咖啡，写代码更有节奏感喵！",
      "轻量又敏捷，小步快跑最舒服啦。",
      "需要快速重构一小段逻辑吗？",
    ],
  },
  atri: {
    characterId: "atri",
    name: "亚托莉 (ATRI)",
    title: "高性能仿生人 · 彩蛋",
    imageUrl: atriImg,
    accentColor: "#e15b64",
    idleGreeting: "哼哼，交给我吧，因为我是高性能的嘛！",
    workingLine: "高性能运算中，请放心交给亚托莉！",
    sleepingLine: "进入低功耗待机休眠模式，后台任务结束立即唤醒…",
    clickLines: [
      "我是高性能的嘛！（挺胸）",
      "虽然是个未知的自定义模型，但亚托莉绝对能派上用场！",
      "请多夸夸我，高性能仿生人可是很需要鼓励的哦～",
      "指令已收到！全速运转中！",
    ],
    easterEgg: true,
  },
} as const satisfies Record<string, CharacterSpec>;

type CharacterKey = keyof typeof CHARACTERS;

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

function normalizeCandidates(context: ModelMascotContext): string[] {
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
  return candidates;
}

function matchFamilyFromModel(context: ModelMascotContext): { key: CharacterKey; matchedBy: string } | null {
  const candidates = normalizeCandidates(context);
  for (const candidate of candidates) {
    for (const rule of MODEL_FAMILY_RULES) {
      if (rule.pattern.test(candidate)) {
        return { key: rule.key, matchedBy: `${rule.label} (${context.modelId || context.modelName})` };
      }
    }
  }
  return null;
}

const previewCharacters: readonly MascotCharacterPreview[] = Object.values(CHARACTERS).map((item) => ({
  id: item.characterId,
  name: item.name,
  title: item.title,
  imageUrl: item.imageUrl,
  accentColor: item.accentColor,
  easterEgg: "easterEgg" in item ? item.easterEgg : undefined,
}));

export const builtinAiChanPlugin: BeautificationPlugin = {
  id: BUILTIN_AI_CHAN_PLUGIN_ID,
  name: "AI 娘虚拟桌宠",
  version: "1.0.0",
  description:
    "根据当前切换的 AI 模型自动展示对应的 Q 版娘化虚拟形象挂件（参考 ai-chan-sheets 设定）；自定义 API 无法推断模型时触发亚托莉 (ATRI) 彩蛋。",
  author: "Clinavat Built-in",
  builtin: true,
  defaultEnabled: false,
  previewCharacters,
  resolveMascot(context) {
    const matched = matchFamilyFromModel(context);
    if (matched) {
      return buildPresentation(CHARACTERS[matched.key], context, matched.matchedBy);
    }

    // Custom API models whose identifier cannot be inferred fall back to ATRI as an Easter egg.
    if (context.isUserApi) {
      return buildPresentation(
        CHARACTERS.atri,
        context,
        context.modelId ? `自定义模型彩蛋 (${context.modelId})` : "自定义 API 默认彩蛋",
      );
    }

    const engineFallback = ENGINE_DEFAULTS[context.engine];
    if (engineFallback) {
      return buildPresentation(CHARACTERS[engineFallback.key], context, engineFallback.label);
    }

    return buildPresentation(CHARACTERS.atri, context, "未知模型彩蛋");
  },
};
