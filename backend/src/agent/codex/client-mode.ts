import path from 'node:path';
import type { AgentConfig, AgentContext, AgentHostInfo, AgentPrompt, HubToolResult, RunServices } from '../types.js';
import type { Project } from '../../models.js';
import { vmProjectRoot, workspacePath } from '../environment.js';
import {
  assertWritable, callHubTool, canInspectProject, externalMcpServersFor, hubToolNamespace, hubToolsFor,
  isClientDirect, isClientMirrored, isSuperAgent, nativeReadsEnabled, orchestrationModeOf, toHubMirrorPath,
} from '../orchestration-tools.js';
import { sanitizeToolSchemaForCompat } from '../../mcp/types.js';
import { resolveSessionMcpSignature } from '../../mcp/client-manager.js';
import { isProtectedInternalSegment, normalizePlatform } from '../../client-host/path-utils.js';

export type CodexInput = { type: 'text'; text: string } | { type: 'image'; url: string };

export const codexInput = (prompt: AgentPrompt): CodexInput[] => [
  ...prompt.images.map(image => ({ type: 'image' as const, url: `data:${image.mediaType};base64,${image.data}` })),
  ...(prompt.text ? [{ type: 'text' as const, text: prompt.text }] : []),
];

export function buildCodexThreadParams(options: {
  context: AgentContext;
  root: string;
  permissions: { sandbox: string; approvalPolicy: string; approvalsReviewer: string };
  baseInstructions?: string;
  developerInstructions: string;
  model?: string;
  effort?: string;
  serviceTier?: string | null;
}) {
  const shell = nativeReadsEnabled(options.context);
  return {
    cwd: options.root,
    sandbox: options.permissions.sandbox,
    approvalPolicy: options.permissions.approvalPolicy,
    approvalsReviewer: options.permissions.approvalsReviewer,
    ...(options.baseInstructions ? { baseInstructions: options.baseInstructions } : {}),
    developerInstructions: options.developerInstructions,
    ...(options.model ? { model: options.model } : {}),
    // "default" asks for standard speed; leaving it out keeps the thread's or CLI's tier.
    ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}),
    config: {
      'features.shell_tool': shell,
      'features.unified_exec': shell,
      'features.view_image': !isClientDirect(options.context),
      'features.multi_agent': !isSuperAgent(options.context),
      'features.goals': true,
      model_reasoning_summary: 'detailed',
      ...(options.effort ? { model_reasoning_effort: options.effort } : {}),
    },
  };
}

export function buildCodexTurnSettings(options: {
  threadId: string;
  root: string;
  permissions: { approvalPolicy: string; approvalsReviewer: string; sandboxPolicy: Record<string, unknown> };
  agentMode?: string | null;
  model?: string;
  effort?: string;
  serviceTier?: string | null;
}) {
  return {
    threadId: options.threadId,
    cwd: options.root,
    approvalPolicy: options.permissions.approvalPolicy,
    approvalsReviewer: options.permissions.approvalsReviewer,
    sandboxPolicy: options.permissions.sandboxPolicy,
    summary: 'detailed',
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
    ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}),
    ...(options.model ? {
      collaborationMode: {
        mode: options.agentMode === 'plan' ? 'plan' : 'default',
        settings: { model: options.model, reasoning_effort: options.effort ?? null, developer_instructions: null },
      },
    } : {}),
  };
}

const extraProtected = new Set(['.claude', '.codex']);

type SessionLike = Pick<AgentContext['session'],
  'engine' | 'native_session_id' | 'orchestration' | 'orchestration_mode' | 'super_read_mode'
  | 'parent_session_id' | 'agent_access' | 'swarm_id' | 'agent_mode' | 'mcp_servers_json' | 'mcp_signature'
> & {
  id?: string | null;
  user_id?: string | null;
  project_id?: string | null;
  agent_profile?: string | null;
  native_inspect_tools?: number | null;
};
type ProjectLike = Pick<Project, 'client_mode'> & { id?: string | null; user_id?: string | null };
type HostLike = Pick<AgentHostInfo, 'kind'>;

/** Deterministic 24-bit FNV-1a hash folded into 1..0xffffff (0 reserved for empty signature). */
function hashMcpSignature24(signature: string | null | undefined): number {
  if (!signature) return 0;
  let hash = 0x811c9dc5;
  for (let i = 0; i < signature.length; i++) {
    hash ^= signature.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const folded = ((hash >>> 24) ^ (hash & 0xffffff)) & 0xffffff;
  return folded === 0 ? 1 : folded;
}

/**
 * Encodes Codex's thread-bound dynamic toolset as an integer stored in `native_inspect_tools`:
 * - bit 0 (1): Super Agent `inspect` tool enabled
 * - bit 1 (2): Mode 1 (client direct) read tools enabled
 * - bit 2 (4): Mode 1 (client direct) write/exec tools enabled
 * - bit 3 (8): Swarm member board tools (`swarm_post` / `swarm_read`) enabled
 * - bits 8..31: deterministic 24-bit hash of effective external MCP signature (0 when no external MCP tools)
 */
export function codexNativeToolsState(
  session: Omit<SessionLike, 'native_session_id' | 'native_inspect_tools'>,
  project?: ProjectLike | null,
  host?: HostLike | null,
  mcpSignature?: string | null,
): number {
  let state = canInspectProject(session) ? 1 : 0;
  const direct = host?.kind === 'client' && project?.client_mode !== 'mirrored';
  if (direct && orchestrationModeOf(session) !== 'super') {
    state |= 2;
    if (session.agent_access !== 'read') state |= 4;
  }
  if (session.parent_session_id && session.swarm_id) state |= 8;
  const resolvedSignature = mcpSignature !== undefined
    ? mcpSignature
    : resolveSessionMcpSignature({ project, session });
  const mcpHash = hashMcpSignature24(resolvedSignature);
  return state + mcpHash * 256;
}

/** True when Codex's persisted native thread was started with a different dynamic toolset and must be renewed. */
export function codexInspectToolsChanged(
  session: SessionLike,
  project?: ProjectLike | null,
  host?: HostLike | null,
  mcpSignature?: string | null,
): boolean {
  if (session.engine !== 'codex' || !session.native_session_id) return false;
  return (session.native_inspect_tools ?? 0) !== codexNativeToolsState(session, project, host, mcpSignature);
}

/** Builds the `dynamicTools` namespaces payload for `thread/start`, or undefined when no Hub/MCP tools are exposed. */
export function codexDynamicToolsPayload(config: Pick<AgentConfig, 'orchestration' | 'mcp'>, context: AgentContext) {
  const namespaces: Array<{
    type: 'namespace';
    name: string;
    description: string;
    tools: Array<{ type: 'function'; name: string; description: string; inputSchema: Record<string, unknown> }>;
  }> = [];
  const tools = hubToolsFor(config, context);
  if (tools.length) {
    namespaces.push({
      type: 'namespace',
      name: hubToolNamespace,
      description: isClientDirect(context)
        ? 'Clinavat tools for client workspace file/shell operations and child agent orchestration.'
        : 'Clinavat tools for starting and directing child agents.',
      tools: tools.map(tool => ({ type: 'function', ...tool })),
    });
  }
  for (const entry of externalMcpServersFor(config, context)) {
    if (!entry.tools.length) continue;
    namespaces.push({
      type: 'namespace',
      name: entry.server.slug,
      description: entry.server.label
        ? `External MCP server "${entry.server.label}" (${entry.server.slug}) tools.`
        : `External MCP server "${entry.server.slug}" tools.`,
      tools: entry.tools.map(tool => ({
        type: 'function',
        name: tool.name,
        description: tool.description ?? tool.name,
        inputSchema: sanitizeToolSchemaForCompat(tool.inputSchema),
      })),
    });
  }
  return namespaces.length ? namespaces : undefined;
}

/** Dispatches a Codex `item/tool/call` to either built-in `clinavat` Hub tools or an enabled external MCP server. */
export async function callCodexDynamicTool(
  services: RunServices,
  namespace: string,
  tool: string,
  args: unknown,
  signal: AbortSignal,
): Promise<HubToolResult> {
  if (namespace === hubToolNamespace) return callHubTool(services, tool, args, signal);
  if (services.config.mcp && externalMcpServersFor(services.config, services.context).some(entry => entry.server.slug === namespace)) {
    return services.config.mcp.callTool(services, namespace, tool, args, signal);
  }
  return { text: `未知的工具：${namespace}.${tool}`, isError: true };
}

export function directDeclineHint(fileChange: boolean): string {
  return fileChange
    ? '客户端直连模式已禁用内置 apply_patch，请使用 clinavat.client_apply_patch、clinavat.client_write_file 或 clinavat.client_edit_file 修改客户端文件。'
    : '客户端直连模式已禁用内置 shell 命令执行，请使用 clinavat.client_exec_command 在客户端执行命令。';
}

/**
 * Validates file change targets in Mode 2 (client mirrored) Codex approvals:
 * - On Windows mirrored projects, rejects paths containing `:` or `\` and guides Codex to workspace-relative POSIX paths.
 * - Rejects UNC, `.git`/`.bin`/`.claude`/`.codex`, ADS `:`, Windows 8.3 short names, invisible chars, and out-of-bounds paths.
 */
export async function validateCodexMirroredFileChanges(
  context: AgentContext,
  cwd: string,
  changes: { path?: unknown }[],
  workspaceDir?: string,
): Promise<string | null> {
  if (!isClientMirrored(context)) return null;
  const isWindows = normalizePlatform(context.host?.platform ?? undefined) === 'windows';
  const vmRoot = vmProjectRoot(context, workspaceDir);
  for (const change of changes) {
    if (typeof change.path !== 'string' || !change.path.trim()) return '补丁包含无效的文件路径';
    const raw = change.path.trim();
    if (/[\0\r\n]/.test(raw)) return '补丁路径包含非法控制字符';
    if (raw.startsWith('\\\\') || raw.startsWith('//')) return '补丁不能使用 UNC 网络路径';
    if (isWindows && (raw.includes(':') || raw.includes('\\'))) {
      return `Windows 镜像模式下内置 apply_patch 请使用相对工作区的 POSIX 路径（不能包含 ":" 或 "\\"，收到：${raw}）。`;
    }
    for (const segment of raw.split(/[\\/]+/)) {
      if (!segment) continue;
      const lower = segment.toLowerCase().replace(/[. ]+$/, '');
      if (isProtectedInternalSegment(segment) || extraProtected.has(lower)) {
        return `不能修改受保护的内部或 Git 目录：${raw}`;
      }
    }
    const vmTarget = path.posix.resolve(cwd, raw);
    if (vmTarget !== vmRoot && !vmTarget.startsWith(`${vmRoot}/`)) {
      return `补丁路径超出项目目录范围：${raw}`;
    }
    try {
      await workspacePath(context.project.local_path, toHubMirrorPath(context, vmTarget), true);
      await assertWritable(context, vmTarget);
    } catch (error) {
      return error instanceof Error ? error.message : '补丁路径校验失败';
    }
  }
  return null;
}
