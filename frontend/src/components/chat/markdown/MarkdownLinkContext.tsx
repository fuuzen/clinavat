import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import type { DevHost, Project, Session } from "../../../types";
import { openWorkspaceWindow } from "../../../windows/launcher";
import { normalizeLineRange } from "../../../windows/types";
import type { ProjectPathContext } from "./pathResolve";
import { useFileStatCache, type FileStatStore } from "./useFileStatCache";

export type LocateProjectPathHandler = (
  path: string,
  kind: "file" | "directory",
  line?: number,
  endLine?: number,
) => void;

export interface MarkdownLinkContextValue {
  project: Project;
  pathContext: ProjectPathContext;
  statCache: FileStatStore;
  openFile: (path: string, line?: number, endLine?: number) => void;
  locatePath: LocateProjectPathHandler;
}

const MarkdownLinkContext = createContext<MarkdownLinkContextValue | null>(null);

export function useMarkdownLinkContext(): MarkdownLinkContextValue | null {
  return useContext(MarkdownLinkContext);
}

interface ProviderProps {
  project: Project;
  session?: Session;
  host?: DevHost;
  onLocatePath?: LocateProjectPathHandler;
  children: ReactNode;
}

export function MarkdownLinkProvider({
  project,
  session,
  host,
  onLocatePath,
  children,
}: ProviderProps) {
  const statCache = useFileStatCache(project.id);
  const agentDirectory = session?.agent_directory ?? null;
  const hostPlatform = host?.device?.platform;
  const hostHomedir = host?.device?.homedir;

  const openFile = useCallback(
    (relPath: string, line?: number, endLine?: number) => {
      const normalized = relPath.trim();
      if (!normalized) return;
      const range = normalizeLineRange(line, endLine);
      openWorkspaceWindow(
        {
          kind: "preview",
          projectId: project.id,
          path: normalized,
          projectName: project.name,
          ...range,
        },
        {
          onFallback: () => {
            onLocatePath?.(normalized, "file", range.line, range.endLine);
          },
        },
      );
    },
    [project.id, project.name, onLocatePath],
  );

  const locatePath = useCallback<LocateProjectPathHandler>(
    (relPath, kind, line, endLine) => {
      const range = normalizeLineRange(line, endLine);
      onLocatePath?.(relPath, kind, range.line, range.endLine);
    },
    [onLocatePath],
  );

  const pathContext = useMemo<ProjectPathContext>(
    () => ({
      project: {
        local_path: project.local_path,
        remote_path: project.remote_path,
        vm_path: project.vm_path,
        parent_project_id: project.parent_project_id,
      },
      session: agentDirectory ? { agent_directory: agentDirectory } : undefined,
      host:
        hostPlatform || hostHomedir
          ? { device: { platform: hostPlatform ?? "linux", homedir: hostHomedir ?? "" } }
          : undefined,
    }),
    [
      project.local_path,
      project.remote_path,
      project.vm_path,
      project.parent_project_id,
      agentDirectory,
      hostPlatform,
      hostHomedir,
    ],
  );

  const value = useMemo<MarkdownLinkContextValue>(
    () => ({
      project,
      pathContext,
      statCache,
      openFile,
      locatePath,
    }),
    [project, pathContext, statCache, openFile, locatePath],
  );

  return <MarkdownLinkContext.Provider value={value}>{children}</MarkdownLinkContext.Provider>;
}
