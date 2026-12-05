import { createContext, useContext, useMemo, type AnchorHTMLAttributes, type HTMLAttributes, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Folder } from "lucide-react";
import { buildDetachedWindowUrl } from "../../../windows/types";
import DiagramBlock from "../../diagrams/DiagramBlock";
import { diagramFence } from "../../diagrams/fence";
import { iconFor } from "../../preview/fileKinds";
import { useMarkdownLinkContext, type MarkdownLinkContextValue } from "./MarkdownLinkContext";
import { chatMarkdownUrlTransform, extractInlineCodePathCandidate } from "./inlineCodePath";
import { resolveLinkTarget, type ResolvedProjectPath } from "./pathResolve";
import { useResolvedFileStat } from "./useFileStatCache";

const markdownRemarkPlugins = [remarkGfm];
const InPreContext = createContext(false);
const InLinkContext = createContext(false);
const StreamingContext = createContext(false);

function formatFileOpenTitle(path: string, line?: number, endLine?: number): string {
  if (line !== undefined) {
    const range = endLine !== undefined && endLine > line ? `${line}-${endLine}` : String(line);
    return `在新窗口打开 ${path}（第 ${range} 行）`;
  }
  return `在新窗口打开 ${path}`;
}

function formatDirectoryLocateTitle(path: string): string {
  return path ? `在工作区定位目录：${path}` : "在工作区定位项目根目录";
}

function extractPlainText(children: ReactNode): string | null {
  if (typeof children === "string") return children;
  if (Array.isArray(children) && children.length > 0 && children.every((item) => typeof item === "string")) {
    return children.join("");
  }
  return null;
}

function ProjectFileAnchor({
  target,
  linkContext,
  streaming,
  children,
}: {
  target: ResolvedProjectPath;
  linkContext: MarkdownLinkContextValue;
  streaming: boolean;
  children?: ReactNode;
}) {
  const statMatch = useResolvedFileStat(
    linkContext.statCache,
    target.path || undefined,
    target.fallbackPath,
    !streaming && !target.isRoot,
  );
  const resolvedPath = statMatch?.path ?? target.path;
  const isDirectory = !!target.isRoot || (statMatch ? statMatch.entry.kind === "directory" : !!target.trailingSlash);
  const title = isDirectory
    ? formatDirectoryLocateTitle(resolvedPath)
    : formatFileOpenTitle(resolvedPath, target.line, target.endLine);

  const previewHref = useMemo(() => {
    if (isDirectory || !resolvedPath) return "#";
    return buildDetachedWindowUrl({
      kind: "preview",
      projectId: linkContext.project.id,
      path: resolvedPath,
      projectName: linkContext.project.name,
      line: target.line,
      endLine: target.endLine,
    });
  }, [isDirectory, resolvedPath, linkContext.project.id, linkContext.project.name, target.line, target.endLine]);

  return (
    <a
      href={previewHref}
      className={`md-file-link${isDirectory ? " md-file-link-dir" : ""}`}
      title={title}
      onClick={(event) => {
        event.preventDefault();
        if (isDirectory) {
          linkContext.locatePath(resolvedPath, "directory");
        } else {
          linkContext.openFile(resolvedPath, target.line, target.endLine);
        }
      }}
    >
      <InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>
    </a>
  );
}

function InlinePathCode({
  text,
  candidate,
  linkContext,
}: {
  text: string;
  candidate: ResolvedProjectPath;
  linkContext: MarkdownLinkContextValue;
}) {
  const statMatch = useResolvedFileStat(linkContext.statCache, candidate.path, candidate.fallbackPath, true);
  if (!statMatch) {
    return <code>{text}</code>;
  }
  const isDirectory = statMatch.entry.kind === "directory";
  const Icon = isDirectory ? Folder : iconFor(statMatch.path);
  const title = isDirectory
    ? formatDirectoryLocateTitle(statMatch.path)
    : formatFileOpenTitle(statMatch.path, candidate.line, candidate.endLine);

  return (
    <button
      type="button"
      className={`md-path-chip${isDirectory ? " md-path-chip-dir" : ""}`}
      title={title}
      onClick={() => {
        if (isDirectory) {
          linkContext.locatePath(statMatch.path, "directory");
        } else {
          linkContext.openFile(statMatch.path, candidate.line, candidate.endLine);
        }
      }}
    >
      <Icon size={11} className="md-path-chip-icon" aria-hidden="true" />
      <span>{text}</span>
    </button>
  );
}

function MarkdownPre({ children }: { children?: ReactNode }) {
  const diagram = diagramFence(children);
  if (diagram) return <DiagramBlock {...diagram} />;
  return (
    <InPreContext.Provider value={true}>
      <pre>{children}</pre>
    </InPreContext.Provider>
  );
}

function MarkdownAnchor({ href, children }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const linkContext = useMarkdownLinkContext();
  const streaming = useContext(StreamingContext);
  if (!linkContext) {
    return <a href={href}>{children}</a>;
  }
  const classified = resolveLinkTarget(href ?? "", linkContext.pathContext);
  if (classified.kind === "blocked") {
    return (
      <span className="md-link-blocked" title="链接已拦截">
        <InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>
      </span>
    );
  }
  if (classified.kind === "hash") {
    return (
      <a href={classified.href}>
        <InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>
      </a>
    );
  }
  if (classified.kind === "external") {
    return (
      <a href={classified.href} target="_blank" rel="noopener noreferrer">
        <InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>
      </a>
    );
  }
  if (classified.kind === "outside") {
    return (
      <span className="md-file-link md-file-link-outside" role="note" title={classified.reason}>
        <InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>
      </span>
    );
  }
  return (
    <ProjectFileAnchor target={classified} linkContext={linkContext} streaming={streaming}>
      {children}
    </ProjectFileAnchor>
  );
}

function MarkdownCode({ children, className }: HTMLAttributes<HTMLElement>) {
  const inPre = useContext(InPreContext);
  const inLink = useContext(InLinkContext);
  const streaming = useContext(StreamingContext);
  const linkContext = useMarkdownLinkContext();

  if (inPre || inLink || streaming || !linkContext || className) {
    return <code className={className}>{children}</code>;
  }
  const plainText = extractPlainText(children);
  if (!plainText) {
    return <code>{children}</code>;
  }
  const candidate = extractInlineCodePathCandidate(plainText, linkContext.pathContext);
  if (!candidate) {
    return <code>{children}</code>;
  }
  return <InlinePathCode text={plainText} candidate={candidate} linkContext={linkContext} />;
}

const plainMarkdownComponents: Components = {
  pre({ children }) {
    const diagram = diagramFence(children);
    return diagram ? <DiagramBlock {...diagram} /> : <pre>{children}</pre>;
  },
};

const chatMarkdownComponents: Components = {
  pre: MarkdownPre,
  a: MarkdownAnchor,
  code: MarkdownCode,
};

export function ChatMarkdownBody({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const linkContext = useMarkdownLinkContext();
  if (!linkContext) {
    return (
      <div className="markdown">
        <ReactMarkdown remarkPlugins={markdownRemarkPlugins} components={plainMarkdownComponents}>
          {text}
        </ReactMarkdown>
      </div>
    );
  }
  return (
    <div className="markdown">
      <StreamingContext.Provider value={streaming}>
        <ReactMarkdown
          remarkPlugins={markdownRemarkPlugins}
          components={chatMarkdownComponents}
          urlTransform={chatMarkdownUrlTransform}
        >
          {text}
        </ReactMarkdown>
      </StreamingContext.Provider>
    </div>
  );
}
