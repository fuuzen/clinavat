import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

// Kept outside the source tree: a local project, including this repository, is mounted into slot machines.
const home = homedir();
const dataHome = process.env.XDG_DATA_HOME || join(home, '.local', 'share');
const configHome = process.env.XDG_CONFIG_HOME || join(home, '.config');
const stateHome = process.env.XDG_STATE_HOME || join(home, '.local', 'state');
const environmentFile = process.env.CLINAVAT_ENV_FILE || join(configHome, 'clinavat', 'hub.env');

const environment = z.object({
  CLINAVAT_DATA_DIR: z.string().default(join(dataHome, 'clinavat')),
  CLINAVAT_WORKSPACE_DIR: z.string().default('/var/tmp/clinavat-workspace'),
  CLINAVAT_MASTER_KEY: z.string().regex(/^[a-f\d]{64}$/i, 'CLINAVAT_MASTER_KEY 必须是 32 字节十六进制密钥'),
  CLINAVAT_HOST: z.string().default('127.0.0.1'),
  CLINAVAT_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  CLINAVAT_WEB_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  VITE_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  CLINAVAT_ORIGIN: z.string().optional(),
  CLINAVAT_COOKIE_SECURE: z.enum(['true', 'false']).default('false'),
  CLINAVAT_REGISTRATION: z.enum(['true', 'false']).default('false'),
  CLINAVAT_CLAUDE_BIN: z.string().default('claude'),
  CLINAVAT_CODEX_BIN: z.string().default('codex'),
  CLINAVAT_AGY_BIN: z.string().default('agy'),
  CLINAVAT_PI_BIN: z.string().default('pi'),
  CLINAVAT_MUTAGEN_BIN: z.string().default('mutagen'),
  CLINAVAT_SSH_BIN: z.string().default('ssh'),
  CLINAVAT_SSH_KEYGEN_BIN: z.string().default('ssh-keygen'),
  CLINAVAT_APPROVAL_TIMEOUT_MS: z.coerce.number().int().min(1000).default(300000),
  CLINAVAT_RUNTIME_IDLE_MS: z.coerce.number().int().min(10_000).default(300_000),
  CLINAVAT_AUTO_SLOT_MIN_REMAINING_PERCENT: z.coerce.number().min(1).max(99).default(20),
  CLINAVAT_UPLOAD_LIMIT_MB: z.coerce.number().int().min(1).max(1024 * 1024).default(1024),
  CLINAVAT_EXECUTION_HOST: z.enum(['process', 'lxd']).default('process'),
  CLINAVAT_LXC_BIN: z.string().default('lxc'),
  CLINAVAT_LXD_REMOTE: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/).default('clinavat-host'),
  CLINAVAT_LXD_PROJECT: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/).default('clinavat'),
  CLINAVAT_LXD_IMAGE: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/).default('clinavat-agent'),
  CLINAVAT_VM_START_TIMEOUT_MS: z.coerce.number().int().min(10_000).default(900_000),
  CLINAVAT_VM_BUS_PORTS: z.coerce.number().int().min(8).max(32).default(32),
  CLINAVAT_VM_ADDRESSES: z.string().regex(/^\d+\.\d+\.\d+\.\d+-\d+\.\d+\.\d+\.\d+$/).default('10.31.0.10-10.31.0.199'),
  CLINAVAT_LXD_WORKSPACE_IMAGE: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/).default('clinavat-workspace'),
  CLINAVAT_WORKSPACE_MEMORY: z.string().regex(/^\d+(MiB|GiB)$/).default('1024MiB'),
  CLINAVAT_IMAGE_BUILDER_ADDRESS: z.ipv4().default('10.31.0.9'),
  CLINAVAT_VM_BRIDGE: z.string().regex(/^\d+\.\d+\.\d+\.\d+\/\d+$/).default('10.31.0.1/24'),
  CLINAVAT_HOST_SSH_PORT: z.coerce.number().int().min(1).max(65535).default(22),
  CLINAVAT_CLIENT_SSH_BIND: z.preprocess(
    value => (typeof value === 'string' ? (value.trim() === '' ? undefined : value.trim()) : value),
    z.string().regex(/^[A-Za-z0-9.:-]+$/, 'CLINAVAT_CLIENT_SSH_BIND 必须是有效的监听地址').default('127.0.0.1'),
  ),
  CLINAVAT_CLIENT_SSH_PORT: z.coerce.number().int().min(1).max(65535).default(2222),
  CLINAVAT_CLIENT_SSH_HOST: z.preprocess(
    value => (typeof value === 'string' ? (value.trim() === '' ? undefined : value.trim()) : value),
    z.string().min(1).optional(),
  ),
  CLINAVAT_GATEWAY_HOST: z.string().trim().regex(/^[A-Za-z0-9.:-]*$/, 'CLINAVAT_GATEWAY_HOST 必须是主机名或 IP').default(''),
  CLINAVAT_GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(22),
  CLINAVAT_GATEWAY_USER: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/).default('root'),
  CLINAVAT_SSH_RELAY_PORT: z.coerce.number().int().min(1).max(65535).default(22100),
  CLINAVAT_SSH_RELAY_DENY: z.string().trim().default('').refine(value => !value || value.split(',').every(entry => {
    const trimmed = entry.trim();
    if (!trimmed) return true;
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(trimmed);
    if (!match) return false;
    const octets = match.slice(1, 5).map(Number);
    const prefix = match[5] === undefined ? 32 : Number(match[5]);
    return octets.every(octet => octet >= 0 && octet <= 255) && prefix >= 0 && prefix <= 32;
  }), 'CLINAVAT_SSH_RELAY_DENY 必须是逗号分隔的 IPv4 或 CIDR 列表'),
}).parse(process.env);
// The parsed config is the only holder of the master key; a later {...process.env} cannot hand it to a child.
delete process.env.CLINAVAT_MASTER_KEY;

export const config = {
  dataDir: resolve(environment.CLINAVAT_DATA_DIR),
  workspaceDir: resolve(environment.CLINAVAT_WORKSPACE_DIR),
  protectedPaths: [resolve(environment.CLINAVAT_DATA_DIR), resolve(environment.CLINAVAT_WORKSPACE_DIR), dirname(environmentFile),
    join(stateHome, 'clinavat'), process.env.CLINAVAT_INSTALL_DIR || join(home, '.local', 'lib', 'clinavat'), join(home, '.ssh'), join(home, 'snap'), join(home, '.claude'), join(home, '.codex'), join(home, '.pi')],
  encryptionKey: environment.CLINAVAT_MASTER_KEY,
  host: environment.CLINAVAT_HOST,
  port: environment.CLINAVAT_PORT,
  webPort: environment.CLINAVAT_WEB_PORT,
  vitePort: process.env.NODE_ENV === 'production' ? undefined : environment.VITE_PORT ?? 5173,
  initialPublicOrigins: environment.CLINAVAT_ORIGIN,
  secureCookie: environment.CLINAVAT_COOKIE_SECURE === 'true',
  registrationEnabled: environment.CLINAVAT_REGISTRATION === 'true',
  claudeBinary: environment.CLINAVAT_CLAUDE_BIN,
  codexBinary: environment.CLINAVAT_CODEX_BIN,
  agyBinary: environment.CLINAVAT_AGY_BIN,
  piBinary: environment.CLINAVAT_PI_BIN,
  mutagenBinary: environment.CLINAVAT_MUTAGEN_BIN,
  sshBinary: environment.CLINAVAT_SSH_BIN,
  sshKeygenBinary: environment.CLINAVAT_SSH_KEYGEN_BIN,
  approvalTimeoutMs: environment.CLINAVAT_APPROVAL_TIMEOUT_MS,
  runtimeIdleMs: environment.CLINAVAT_RUNTIME_IDLE_MS,
  autoSlotMinRemainingPercent: environment.CLINAVAT_AUTO_SLOT_MIN_REMAINING_PERCENT,
  uploadLimitBytes: environment.CLINAVAT_UPLOAD_LIMIT_MB * 1024 * 1024,
  executionHost: environment.CLINAVAT_EXECUTION_HOST,
  lxcBinary: environment.CLINAVAT_LXC_BIN,
  lxdRemote: environment.CLINAVAT_LXD_REMOTE,
  lxdProject: environment.CLINAVAT_LXD_PROJECT,
  lxdImage: environment.CLINAVAT_LXD_IMAGE,
  vmStartTimeoutMs: environment.CLINAVAT_VM_START_TIMEOUT_MS,
  vmBusPorts: environment.CLINAVAT_VM_BUS_PORTS,
  vmAddresses: environment.CLINAVAT_VM_ADDRESSES,
  lxdWorkspaceImage: environment.CLINAVAT_LXD_WORKSPACE_IMAGE,
  workspaceMemory: environment.CLINAVAT_WORKSPACE_MEMORY,
  imageBuilderAddress: environment.CLINAVAT_IMAGE_BUILDER_ADDRESS,
  /** The host's address on the VM bridge and the bridge's prefix length, as LXD reports `ipv4.address`. */
  vmBridge: environment.CLINAVAT_VM_BRIDGE,
  hostSshPort: environment.CLINAVAT_HOST_SSH_PORT,
  clientSshBind: environment.CLINAVAT_CLIENT_SSH_BIND,
  clientSshPort: environment.CLINAVAT_CLIENT_SSH_PORT,
  clientSshHost: environment.CLINAVAT_CLIENT_SSH_HOST,
  gateway: environment.CLINAVAT_GATEWAY_HOST ? {
    host: environment.CLINAVAT_GATEWAY_HOST, port: environment.CLINAVAT_GATEWAY_PORT, username: environment.CLINAVAT_GATEWAY_USER,
  } : undefined,
  sshRelayPort: environment.CLINAVAT_SSH_RELAY_PORT,
  sshRelayDeny: environment.CLINAVAT_SSH_RELAY_DENY.split(',').map(entry => entry.trim()).filter(Boolean),
};

export type Config = typeof config;
