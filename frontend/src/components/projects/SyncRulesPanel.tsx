import { useMemo, type ReactNode } from "react";
import { HardDrive, LoaderCircle, RefreshCw } from "lucide-react";
import type { SyncScan } from "../../types";
import { groupByDirectory, literalIgnore } from "./linkGroups";
import SyncScanSummary from "./SyncScanSummary";

export function appendRulePaths(rules: string, paths: string[], comment?: string): string {
  const existing = new Set(rules.split(/\r?\n/).map((line) => line.trim()));
  const additions = paths.map(literalIgnore).filter((rule) => !existing.has(rule));
  if (!additions.length) return rules;
  const base = rules.trimEnd();
  const header = comment ? `${comment}\n` : "";
  return `${base}${base ? "\n" : ""}${header}${additions.join("\n")}\n`;
}

export function toggleRulePath(rules: string, path: string): string {
  const target = literalIgnore(path);
  const lines = rules.split(/\r?\n/);
  const matched = lines.some((line) => line.trim() === target);
  if (matched) {
    const remaining = lines.filter((line) => line.trim() !== target);
    const trimmed = remaining.join("\n").trimEnd();
    return trimmed ? `${trimmed}\n` : "";
  }
  const base = rules.trimEnd();
  return `${base}${base ? "\n" : ""}${target}\n`;
}

export function activeExcludedPaths(rules: string, scan: SyncScan | null): Set<string> {
  const activeLines = new Set(rules.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  const paths = new Set<string>();
  if (!scan) return paths;
  for (const entry of scan.entries) {
    if (activeLines.has(literalIgnore(entry.path))) paths.add(entry.path);
  }
  for (const { directory, items } of groupByDirectory(scan.links)) {
    if (directory && items.length > 1) {
      if (activeLines.has(literalIgnore(directory))) paths.add(directory);
    } else {
      for (const link of items) {
        if (activeLines.has(literalIgnore(link.path))) paths.add(link.path);
      }
    }
  }
  return paths;
}

interface Props {
  summaryLabel: string;
  summaryTitle?: string;
  canScan: boolean;
  scan: SyncScan | null;
  scanning: boolean;
  scanError: string;
  onRescan?: () => void;
  extraActions?: ReactNode;
  rules: string;
  onChangeRules: (next: string) => void;
  defaults: string[] | null;
  disabled: boolean;
  scanHeadingPrefix: string;
  scanHint: string;
  secondaryHint?: string;
  autoFocusEditor?: boolean;
}

export default function SyncRulesPanel({
  summaryLabel,
  summaryTitle,
  canScan,
  scan,
  scanning,
  scanError,
  onRescan,
  extraActions,
  rules,
  onChangeRules,
  defaults,
  disabled,
  scanHeadingPrefix,
  scanHint,
  secondaryHint,
  autoFocusEditor,
}: Props) {
  const excluded = useMemo(() => activeExcludedPaths(rules, scan), [rules, scan]);

  return (
    <>
      <div className="sync-manage-bar">
        <span className="sync-manage-usage" title={summaryTitle}>
          <HardDrive size={13} aria-hidden="true" />
          <span className="sync-manage-label">{summaryLabel}</span>
        </span>
        {(canScan || extraActions) && (
          <div className="sync-manage-actions">
            {canScan && onRescan && (
              <button
                type="button"
                className="button button-ghost button-small"
                disabled={scanning || disabled}
                onClick={onRescan}
              >
                <RefreshCw size={13} className={scanning ? "spin" : ""} />
                {scanning ? "扫描中…" : "重新扫描"}
              </button>
            )}
            {extraActions}
          </div>
        )}
      </div>
      {canScan && (
        <>
          {scanning && !scan ? (
            <div className="sync-scan sync-scan-loading">
              <LoaderCircle size={15} className="spin" />
              <span>正在扫描开发机目录中体积最大的文件与目录…</span>
            </div>
          ) : scan ? (
            <SyncScanSummary
              scan={scan}
              excluded={excluded}
              disabled={disabled}
              headingPrefix={scanHeadingPrefix}
              hint={scanHint}
              onToggle={(path) => onChangeRules(toggleRulePath(rules, path))}
            />
          ) : null}
          {scanError && (
            <div className="inline-error" role="alert">
              {scanError}
            </div>
          )}
        </>
      )}
      <label>
        当前同步排除规则
        <textarea
          className="sync-rules-editor"
          autoFocus={autoFocusEditor}
          value={rules}
          onChange={(event) => onChangeRules(event.target.value)}
          disabled={disabled}
          spellCheck={false}
          placeholder={"/runs\n/third_party/bin"}
        />
      </label>
      <p className="form-hint">
        每行一条 Mutagen 忽略规则：# 开头为注释，! 表示重新包含，以 / 开头只匹配项目根目录下的路径。规则由 Clinavat 保存，不会在开发机上写文件；Git 忽略的未跟踪文件会自动排除。
      </p>
      {secondaryHint && <p className="form-hint">{secondaryHint}</p>}
      {defaults && defaults.length > 0 && (
        <details className="sync-rules-defaults">
          <summary>内置规则（始终生效）</summary>
          <code>{defaults.join("  ")}</code>
        </details>
      )}
    </>
  );
}
