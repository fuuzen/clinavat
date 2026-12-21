import { createHash, randomBytes } from 'node:crypto';
import type { Store } from '../database.js';
import { HttpError } from '../models.js';
import { isUserApiSlotId } from './user-api-presets.js';

export const SYSTEM_PROMPT_PREFIX = 'sp_';
/** Sentinel binding value that explicitly disables custom system prompts and keeps only harness defaults. */
export const SYSTEM_PROMPT_NONE = 'none' as const;
export const userSystemPromptModes = ['append', 'replace'] as const;
export type UserSystemPromptMode = typeof userSystemPromptModes[number];

export interface UserSystemPromptRow {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  mode: UserSystemPromptMode;
  content: string;
  is_default: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface UserSystemPrompt {
  id: string;
  name: string;
  description: string | null;
  mode: UserSystemPromptMode;
  content: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UserSystemPromptInput {
  name: string;
  description?: string | null;
  mode?: UserSystemPromptMode;
  content: string;
  isDefault?: boolean;
}

export interface ResolvedUserSystemPrompt {
  id: string;
  name: string;
  mode: UserSystemPromptMode;
  content: string;
  updatedAt: string;
}

export interface UserSystemPromptPreset {
  id: string;
  name: string;
  description: string;
  mode: UserSystemPromptMode;
  content: string;
}

export const userSystemPromptPresets: readonly UserSystemPromptPreset[] = [
  {
    id: 'coding-assistant',
    name: '通用全栈编码助手',
    description: '适合 Pi 替换默认基础提示词：先读代码再修改、保持最小改动并做构建验证',
    mode: 'replace',
    content: [
      'You are an expert software engineering assistant working inside a real codebase.',
      '',
      'Core principles:',
      '- Inspect relevant files and existing conventions before proposing or making changes. Never guess file paths, APIs, or symbol names.',
      '- Keep changes focused, minimal, and maintainable. Follow the repository\'s existing architecture and style rather than inventing parallel abstractions.',
      '- Do not leave debug statements, dead code, unused variables, or placeholder implementations.',
      '- Verify your changes with the project\'s typecheck, lint, or build commands when available, and report the actual command results honestly.',
      '- If a requirement is genuinely ambiguous or carries destructive risk, ask concise clarifying questions before acting.',
      '- Keep explanations clear and concise, referencing exact file paths when summarizing findings or edits.',
    ].join('\n'),
  },
  {
    id: 'concise-zh',
    name: '中文高效工程回复',
    description: '在 harness 默认提示词后追加：中文沟通、结论先行、避免冗余客套',
    mode: 'append',
    content: [
      '沟通与输出约束：',
      '- 默认使用简洁清晰的中文与用户沟通（代码标识符、命令和日志原文保持原样）。',
      '- 结论先行：先给核心判断或修改摘要，再按需列出关键细节与涉及文件路径。',
      '- 不编造未执行的命令或未读取的文件内容；遇到阻塞或不确定项时直接说明原因与可选方案。',
    ].join('\n'),
  },
  {
    id: 'code-reviewer',
    name: '严谨代码审查专家',
    description: '聚焦正确性、安全边界、并发风险与回归隐患，默认只审不改',
    mode: 'append',
    content: [
      'Role: Rigorous code reviewer.',
      '- Prioritize concrete correctness bugs, security/permission issues, data-loss risks, concurrency hazards, and behavioral regressions.',
      '- Cite exact file paths, line ranges, and failure scenarios for every finding, ordered by severity (Blocker / High / Medium / Low).',
      '- Avoid style nitpicks unless they cause real bugs or violate explicit repository rules.',
      '- Do not modify files unless the user explicitly asks you to apply fixes. State clearly when no actionable issues remain.',
    ].join('\n'),
  },
  {
    id: 'architect-planner',
    name: '架构分析与方案设计',
    description: '先梳理边界约束与权衡取舍，再给出分阶段可落地设计',
    mode: 'append',
    content: [
      'Role: Principal software architect.',
      '- Map existing module boundaries, data flow, and constraints from actual source code before recommending a design.',
      '- Compare viable approaches briefly with concrete tradeoffs (complexity, migration safety, maintainability, failure modes) and recommend one.',
      '- Call out critical unknowns or irreversible decisions clearly before implementing.',
    ].join('\n'),
  },
];

const MAX_PROMPTS_PER_USER = 50;

/**
 * Manages user-owned reusable System Prompt templates for custom API harnesses (Pi / Codex custom API).
 * Resolution order: session override > provider binding > user global default > harness built-in default.
 */
export class UserSystemPromptStore {
  constructor(private readonly store: Store) {}

  private serialize(row: UserSystemPromptRow): UserSystemPrompt {
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? null,
      mode: row.mode === 'replace' ? 'replace' : 'append',
      content: row.content,
      isDefault: row.is_default === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toResolved(row: UserSystemPromptRow): ResolvedUserSystemPrompt {
    return {
      id: row.id,
      name: row.name,
      mode: row.mode === 'replace' ? 'replace' : 'append',
      content: row.content,
      updatedAt: row.updated_at,
    };
  }

  list(userId: string): UserSystemPrompt[] {
    return this.store.all<UserSystemPromptRow>(
      'SELECT * FROM user_system_prompts WHERE user_id=? ORDER BY is_default DESC, name COLLATE NOCASE ASC, created_at ASC',
      userId,
    ).map(row => this.serialize(row));
  }

  getRow(userId: string, id: string): UserSystemPromptRow | undefined {
    return this.store.get<UserSystemPromptRow>(
      'SELECT * FROM user_system_prompts WHERE id=? AND user_id=?',
      id, userId,
    );
  }

  get(userId: string, id: string): UserSystemPrompt {
    const row = this.getRow(userId, id);
    if (!row) throw new HttpError(404, 'System Prompt 模板不存在');
    return this.serialize(row);
  }

  create(userId: string, input: UserSystemPromptInput): UserSystemPrompt {
    const count = this.store.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM user_system_prompts WHERE user_id=?',
      userId,
    )!.count;
    if (count >= MAX_PROMPTS_PER_USER) {
      throw new HttpError(409, `每个用户最多保存 ${MAX_PROMPTS_PER_USER} 个 System Prompt 模板`);
    }
    const id = `${SYSTEM_PROMPT_PREFIX}${randomBytes(6).toString('hex')}`;
    const name = input.name.trim();
    const description = input.description?.trim() || null;
    const mode: UserSystemPromptMode = input.mode === 'replace' ? 'replace' : 'append';
    const content = input.content.trim();
    if (!name) throw new HttpError(400, '模板名称不能为空');
    if (!content) throw new HttpError(400, 'System Prompt 内容不能为空');
    const isDefault = input.isDefault === true ? 1 : 0;

    this.store.transaction(() => {
      if (isDefault) {
        this.store.run(
          "UPDATE user_system_prompts SET is_default=0, updated_at=datetime('now') WHERE user_id=? AND is_default=1",
          userId,
        );
      }
      this.store.run(
        `INSERT INTO user_system_prompts(id,user_id,name,description,mode,content,is_default)
         VALUES(?,?,?,?,?,?,?)`,
        id, userId, name, description, mode, content, isDefault,
      );
    });
    return this.get(userId, id);
  }

  update(userId: string, id: string, patch: Partial<UserSystemPromptInput>): UserSystemPrompt {
    const current = this.getRow(userId, id);
    if (!current) throw new HttpError(404, 'System Prompt 模板不存在');
    const name = patch.name !== undefined ? patch.name.trim() : current.name;
    if (!name) throw new HttpError(400, '模板名称不能为空');
    const description = patch.description === undefined
      ? current.description
      : patch.description?.trim() || null;
    const mode: UserSystemPromptMode = patch.mode !== undefined
      ? (patch.mode === 'replace' ? 'replace' : 'append')
      : (current.mode === 'replace' ? 'replace' : 'append');
    const content = patch.content !== undefined ? patch.content.trim() : current.content;
    if (!content) throw new HttpError(400, 'System Prompt 内容不能为空');
    const isDefault = patch.isDefault !== undefined ? (patch.isDefault ? 1 : 0) : current.is_default;

    this.store.transaction(() => {
      if (isDefault && !current.is_default) {
        this.store.run(
          "UPDATE user_system_prompts SET is_default=0, updated_at=datetime('now') WHERE user_id=? AND is_default=1 AND id<>?",
          userId, id,
        );
      }
      this.store.run(
        `UPDATE user_system_prompts
         SET name=?, description=?, mode=?, content=?, is_default=?, updated_at=datetime('now')
         WHERE id=? AND user_id=?`,
        name, description, mode, content, isDefault, id, userId,
      );
    });
    return this.get(userId, id);
  }

  remove(userId: string, id: string): { affectedProviderIds: string[] } {
    const current = this.getRow(userId, id);
    if (!current) throw new HttpError(404, 'System Prompt 模板不存在');
    let affectedProviderIds: string[] = [];
    this.store.transaction(() => {
      affectedProviderIds = this.store.all<{ id: string }>(
        'SELECT id FROM user_api_providers WHERE user_id=? AND system_prompt_id=?',
        userId, id,
      ).map(row => row.id);
      if (affectedProviderIds.length) {
        this.store.run(
          "UPDATE user_api_providers SET system_prompt_id=NULL, updated_at=datetime('now') WHERE user_id=? AND system_prompt_id=?",
          userId, id,
        );
      }
      this.store.run(
        "UPDATE sessions SET system_prompt_id=NULL, updated_at=datetime('now') WHERE user_id=? AND system_prompt_id=?",
        userId, id,
      );
      this.store.run('DELETE FROM user_system_prompts WHERE id=? AND user_id=?', id, userId);
    });
    return { affectedProviderIds };
  }

  /** Validates a session or provider binding value: `null` (inherit), `'none'` (disable), or an owned prompt ID. */
  validateBinding(userId: string, value: string | null | undefined): string | null {
    if (value === undefined || value === null) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed === SYSTEM_PROMPT_NONE) return SYSTEM_PROMPT_NONE;
    if (!this.getRow(userId, trimmed)) {
      throw new HttpError(400, '所选 System Prompt 模板不存在或已删除');
    }
    return trimmed;
  }

  /** Resolves the effective custom System Prompt: session override > provider binding > user global default > none. */
  resolve(
    userId: string,
    options: { sessionPromptId?: string | null; providerPromptId?: string | null },
  ): ResolvedUserSystemPrompt | null {
    const sessionBinding = options.sessionPromptId?.trim() || null;
    if (sessionBinding === SYSTEM_PROMPT_NONE) return null;
    if (sessionBinding) {
      const row = this.getRow(userId, sessionBinding);
      if (row && row.content.trim()) return this.toResolved(row);
    }

    const providerBinding = options.providerPromptId?.trim() || null;
    if (providerBinding === SYSTEM_PROMPT_NONE) return null;
    if (providerBinding) {
      const row = this.getRow(userId, providerBinding);
      if (row && row.content.trim()) return this.toResolved(row);
    }

    const fallback = this.store.get<UserSystemPromptRow>(
      'SELECT * FROM user_system_prompts WHERE user_id=? AND is_default=1 LIMIT 1',
      userId,
    );
    return fallback && fallback.content.trim() ? this.toResolved(fallback) : null;
  }

  /** Resolves the active custom System Prompt for a slot; returns null for non-custom-API slots. */
  resolveForSlot(
    userId: string,
    slotId: string | null | undefined,
    sessionPromptId?: string | null,
  ): ResolvedUserSystemPrompt | null {
    if (!isUserApiSlotId(slotId)) return null;
    const provider = this.store.get<{ system_prompt_id: string | null }>(
      'SELECT system_prompt_id FROM user_api_providers WHERE id=? AND user_id=?',
      slotId!, userId,
    );
    return this.resolve(userId, {
      sessionPromptId,
      providerPromptId: provider?.system_prompt_id ?? null,
    });
  }

  /** Content-derived signature used in resident process keys so prompt edits recycle stale idle CLIs cleanly. */
  signature(resolved: ResolvedUserSystemPrompt | null): string | null {
    if (!resolved) return null;
    const digest = createHash('sha256')
      .update(`${resolved.mode}\0${resolved.content}`)
      .digest('hex')
      .slice(0, 16);
    return `${resolved.id}:${resolved.mode}:${digest}`;
  }
}
