import { defaultSiteSettings, type SiteSettings } from "../src/site/settings";
import type { AgentPanelView, AgentPreferences, AgentProfile, Approval, DevHost, Message, Project, QuestionPolicy, QuestionPreference, Session, Slot, Turn, UsageSettings, User } from "../src/types";
import { createFixtures } from "./fixtures";

export interface DemoMessage extends Message {
  session_id: string;
}

export interface DemoQuestion {
  id: string;
  session_id: string;
  status: "pending";
  timeout_ms: number;
  on_timeout: QuestionPolicy["mode"];
  questions: { id: string; header: string; question: string; multiSelect?: boolean; options?: { label: string; description: string }[] }[];
}

export interface DemoState {
  signedIn: boolean;
  user: User;
  users: User[];
  slots: Slot[];
  hosts: DevHost[];
  projects: Project[];
  sessions: Session[];
  messages: DemoMessage[];
  turns: Turn[];
  agentPanels: Record<string, AgentPanelView>;
  projectMemories: Record<string, AgentPanelView["memories"]>;
  agentProfiles: AgentProfile[];
  approvals: Approval[];
  questions: DemoQuestion[];
  siteSettings: SiteSettings;
  siteAccess: { publicUrls: string[]; localOrigins: string[]; revision: number };
  siteQuestions: QuestionPolicy;
  userQuestions: QuestionPreference;
  usageSettings: UsageSettings;
  agentDefaults: AgentPreferences;
}

export const db: DemoState = {
  signedIn: true,
  siteSettings: structuredClone(defaultSiteSettings),
  siteAccess: { publicUrls: [location.origin], localOrigins: [], revision: 1 },
  approvals: [],
  questions: [],
  siteQuestions: { mode: "skip", timeoutMs: 5 * 60_000 },
  userQuestions: { mode: null, timeoutMs: null },
  usageSettings: { refreshIntervalMs: 12 * 3_600_000, staleAfterMs: 12 * 3_600_000 },
  agentDefaults: {
    claude: { model: null, reasoningEffort: null, serviceTier: null, permissionMode: null },
    codex: { model: null, reasoningEffort: null, serviceTier: null, permissionMode: null },
    antigravity: { model: null, reasoningEffort: null, serviceTier: null, permissionMode: null },
    pi: { model: null, reasoningEffort: null, serviceTier: null, permissionMode: null },
  },
  ...createFixtures(),
};

export function timestamp(offsetMinutes = 0): string {
  return new Date(Date.now() + offsetMinutes * 60_000).toISOString();
}

export function findSession(id: string): Session | undefined {
  return db.sessions.find((session) => session.id === id);
}

export function touchSession(id: string, changes: Partial<Session>): Session | undefined {
  const session = findSession(id);
  if (session) Object.assign(session, changes, { updated_at: timestamp() });
  return session;
}
