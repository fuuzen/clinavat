export const workItemStatuses = ['pending', 'in_progress', 'verifying', 'blocked', 'completed', 'cancelled'] as const;
export type WorkItemStatus = typeof workItemStatuses[number];

export interface WorkItemRow {
  id: string;
  master_session_id: string;
  stage: number;
  seq: number;
  title: string;
  description: string | null;
  acceptance: string | null;
  status: WorkItemStatus;
  assigned_agent: string | null;
  depends_on: string | null;
  summary: string | null;
  review_rounds: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkItemView {
  id: string;
  code: string;
  stage: number;
  title: string;
  description: string | null;
  acceptance: string | null;
  status: WorkItemStatus;
  assignedAgent: string | null;
  dependsOn: string[];
  summary: string | null;
  reviewRounds: number;
  archivedAt: string | null;
  updatedAt: string;
}

export interface WorkBoardListView {
  tasks: WorkItemView[];
  archivedCount: number;
  currentStage: number;
  archivedTasks?: WorkItemView[];
}

export interface WorkBoardArchiveResult {
  archived: WorkItemView[];
  tasks: WorkItemView[];
  archivedCount: number;
  currentStage: number;
}

export interface NewWorkItem {
  title: string;
  description?: string;
  acceptance?: string;
  assignedAgent?: string;
  dependsOn?: string[];
}

export interface WorkItemPatch {
  task: string;
  title?: string;
  status?: WorkItemStatus;
  assignedAgent?: string | null;
  acceptance?: string | null;
  summary?: string | null;
}

export interface TaskBoardToolInput {
  action: 'list' | 'get' | 'add' | 'update' | 'archive';
  task?: string;
  verbose?: boolean;
  tasks?: NewWorkItem[];
  updates?: WorkItemPatch[];
  codes?: string[];
  includeArchived?: boolean;
}

const compactField = (value: string | null, limit = 180): { text: string | null; truncated: boolean } => {
  if (!value) return { text: null, truncated: false };
  const single = value.replace(/\s+/g, ' ').trim();
  if (single.length <= limit) return { text: single, truncated: false };
  return { text: `${single.slice(0, limit)}…`, truncated: true };
};

export function compactWorkItem(item: WorkItemView) {
  const description = compactField(item.description);
  const acceptance = compactField(item.acceptance);
  const summary = compactField(item.summary, 240);
  const truncated = description.truncated || acceptance.truncated || summary.truncated;
  return {
    code: item.code,
    stage: item.stage,
    title: item.title,
    status: item.status,
    ...(item.assignedAgent ? { assignedAgent: item.assignedAgent } : {}),
    ...(item.dependsOn.length ? { dependsOn: item.dependsOn } : {}),
    ...(description.text ? { description: description.text } : {}),
    ...(acceptance.text ? { acceptance: acceptance.text } : {}),
    ...(summary.text ? { summary: summary.text } : {}),
    ...(item.reviewRounds ? { reviewRounds: item.reviewRounds } : {}),
    ...(item.archivedAt ? { archivedAt: item.archivedAt } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}
