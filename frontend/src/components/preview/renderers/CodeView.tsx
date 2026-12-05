import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { FileX2 } from "lucide-react";
import { highlight, languageFor } from "../highlight";
import type { RendererProps } from "../fileKinds";
import { PreviewMessage } from "./PreviewStates";

interface CodeBlockProps {
  code: string;
  language?: string;
  numbered?: boolean;
  wrap?: boolean;
  line?: number;
  endLine?: number;
  locateKey?: number;
}

export function CodeBlock({
  code,
  language,
  numbered = false,
  wrap = false,
  line,
  endLine,
  locateKey,
}: CodeBlockProps) {
  const [html, setHtml] = useState<string>();
  const containerRef = useRef<HTMLDivElement>(null);
  const trimmed = code.replace(/\n$/, "");
  useEffect(() => {
    let cancelled = false;
    setHtml(undefined);
    highlight(trimmed, language)
      // Shiki separates line spans with newlines; dropping them lets each line be a block with its own gutter.
      .then((result) => !cancelled && setHtml(result?.replace(/<\/span>\n<span class="line">/g, '</span><span class="line">')))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [trimmed, language]);
  const lines = useMemo(() => trimmed.split("\n"), [trimmed]);
  const lineCount = lines.length;
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const lineNodes = container.querySelectorAll<HTMLElement>(".line");
    for (const node of lineNodes) {
      node.classList.remove("line-highlighted");
    }
    if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1 || lineNodes.length === 0) {
      return;
    }
    const start = Math.min(Math.max(1, line), lineNodes.length);
    const rawEnd = typeof endLine === "number" && Number.isSafeInteger(endLine) && endLine >= line ? endLine : line;
    const end = Math.min(Math.max(start, rawEnd), lineNodes.length);
    for (let index = start; index <= end; index++) {
      lineNodes[index - 1]?.classList.add("line-highlighted");
    }
    lineNodes[start - 1]?.scrollIntoView({ block: "center" });
  }, [html, lines.length, line, endLine, locateKey]);
  const className = `code-block${numbered ? " numbered" : ""}${wrap ? " wrap" : ""}`;
  const style = { "--gutter": `${String(lineCount).length + 2.4}ch` } as CSSProperties;
  if (html) return <div ref={containerRef} className={className} style={style} dangerouslySetInnerHTML={{ __html: html }} />;
  return (
    <div ref={containerRef} className={className} style={style}>
      <pre className="shiki">
        <code>
          {lines.map((lineText, index) => (
            <span className="line" key={index}>
              {lineText}
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
}

export default function CodeView({ source, wrap, line, endLine, locateKey }: RendererProps) {
  const code = source.content ?? "";
  if (!code) return <PreviewMessage source={source} icon={FileX2} title="这是一个空文件" />;
  return (
    <div className="preview-scroll">
      <CodeBlock
        code={code}
        language={languageFor(source.path)}
        numbered
        wrap={wrap}
        line={line}
        endLine={endLine}
        locateKey={locateKey}
      />
    </div>
  );
}
