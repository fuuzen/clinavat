import { useState } from "react";
import { FileCode2, Plus, X } from "lucide-react";
import type { CodexCustomApiFeatures, UserApiHarness, UserApiModelConfig, UserApiProtocol } from "../../types";

export interface HeaderDraftEntry {
  key: string;
  value: string;
}

export interface ParsedCodexToml {
  label?: string;
  baseUrl?: string;
  modelCatalogUrl?: string;
  apiProtocol?: UserApiProtocol;
  apiKey?: string;
  supportsWebsockets?: boolean;
  headers?: HeaderDraftEntry[];
  codexFeatures?: CodexCustomApiFeatures;
  model?: UserApiModelConfig;
}

/** Lightweight parser for common Codex `config.toml` snippets so users can paste and prefill the form. */
export function parseCodexConfigToml(raw: string): ParsedCodexToml {
  const result: ParsedCodexToml = {};
  const features: CodexCustomApiFeatures = {};
  let section = "";

  const stripQuotes = (val: string) => {
    const trimmed = val.trim();
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const secMatch = /^\[([^\]]+)\]$/.exec(line);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const valRaw = line.slice(eq + 1).trim();
    const val = stripQuotes(valRaw);
    const boolVal = valRaw === "true" ? true : valRaw === "false" ? false : undefined;

    if (!section) {
      if (key === "model" && val) result.model = { id: val, reasoning: true, input: ["text"] };
      if (key === "web_search" && (val === "live" || val === "cached" || val === "disabled")) features.webSearch = val;
    } else if (section === "sandbox_workspace_write") {
      if (key === "network_access" && boolVal !== undefined) features.sandboxNetworkAccess = boolVal;
    } else if (section === "features") {
      if (key === "api_key_model_discovery" && boolVal !== undefined) features.apiKeyModelDiscovery = boolVal;
      if (key === "image_generation" && boolVal !== undefined) features.imageGeneration = boolVal;
      if (key === "responses_websockets_v2" && boolVal !== undefined) features.responsesWebsocketsV2 = boolVal;
      if (key === "goals" && boolVal !== undefined) features.goals = boolVal;
    } else if (section.startsWith("model_providers.")) {
      if (key === "name" && val) result.label = val;
      if (key === "base_url" && val) result.baseUrl = val;
      if (key === "model_catalog_url" && val) result.modelCatalogUrl = val;
      if (key === "experimental_bearer_token" && val) result.apiKey = val;
      if (key === "supports_websockets" && boolVal !== undefined) result.supportsWebsockets = boolVal;
      if (key === "wire_api") {
        if (val === "chat") {
          features.wireApi = "chat";
          result.apiProtocol = "openai-completions";
        } else if (val === "responses") {
          features.wireApi = "responses";
          result.apiProtocol = "openai-responses";
        }
      }
      if (key === "http_headers" && valRaw.startsWith("{") && valRaw.endsWith("}")) {
        const inner = valRaw.slice(1, -1);
        const headers: HeaderDraftEntry[] = [];
        for (const match of inner.matchAll(/["']?([A-Za-z0-9_-]+)["']?\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
          headers.push({ key: match[1], value: match[2] ?? match[3] ?? "" });
        }
        if (headers.length) result.headers = headers;
      }
    }
  }
  if (Object.keys(features).length) result.codexFeatures = features;
  return result;
}

interface Props {
  harness: UserApiHarness;
  modelCatalogUrl: string;
  supportsWebsockets: boolean;
  codexFeatures: CodexCustomApiFeatures;
  headers: HeaderDraftEntry[];
  existingHeaderNames: string[];
  clearHeaders: boolean;
  onChangeModelCatalogUrl: (value: string) => void;
  onChangeSupportsWebsockets: (value: boolean) => void;
  onChangeCodexFeatures: (next: CodexCustomApiFeatures) => void;
  onChangeHeaders: (next: HeaderDraftEntry[]) => void;
  onChangeClearHeaders: (clear: boolean) => void;
  onImportToml: (parsed: ParsedCodexToml) => void;
}

export default function CustomApiCodexFields(props: Props) {
  const [showImport, setShowImport] = useState(false);
  const [tomlText, setTomlText] = useState("");
  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");

  function addHeader() {
    const key = newKey.trim();
    if (!key) return;
    const filtered = props.headers.filter((item) => item.key !== key);
    props.onChangeHeaders([...filtered, { key, value: newVal }]);
    props.onChangeClearHeaders(false);
    setNewKey("");
    setNewVal("");
  }

  return (
    <div className="custom-api-advanced">
      {props.harness === "codex" && (
        <div className="custom-api-codex-section">
          <div className="custom-api-codex-head">
            <span>Codex 专属配置</span>
            <button
              type="button"
              className="button button-ghost button-small"
              onClick={() => setShowImport((v) => !v)}
            >
              <FileCode2 size={13} />
              {showImport ? "收起导入" : "从 config.toml 快捷填入"}
            </button>
          </div>

          {showImport && (
            <div className="custom-api-toml-import">
              <textarea
                rows={6}
                value={tomlText}
                onChange={(event) => setTomlText(event.target.value)}
                placeholder={'粘贴 Codex config.toml 片段，自动识别 base_url / model / experimental_bearer_token / http_headers / [features]…'}
              />
              <button
                type="button"
                className="button button-secondary button-small"
                disabled={!tomlText.trim()}
                onClick={() => {
                  props.onImportToml(parseCodexConfigToml(tomlText));
                  setShowImport(false);
                  setTomlText("");
                }}
              >
                解析并填入表单
              </button>
            </div>
          )}

          <div className="form-row">
            <label>
              Model Catalog URL（可选，默认 Base URL + /models）
              <input
                type="url"
                value={props.modelCatalogUrl}
                onChange={(event) => props.onChangeModelCatalogUrl(event.target.value)}
                placeholder="https://api.example.com/v1/models"
                maxLength={500}
              />
            </label>
            <label>
              Web Search
              <select
                value={props.codexFeatures.webSearch ?? "live"}
                onChange={(event) => props.onChangeCodexFeatures({
                  ...props.codexFeatures,
                  webSearch: event.target.value as "live" | "cached" | "disabled",
                })}
              >
                <option value="live">live（实时联网搜索）</option>
                <option value="cached">cached（缓存索引）</option>
                <option value="disabled">disabled（禁用）</option>
              </select>
            </label>
          </div>

          <div className="custom-api-checkbox-row">
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={props.supportsWebsockets}
                onChange={(event) => {
                  const checked = event.target.checked;
                  props.onChangeSupportsWebsockets(checked);
                  props.onChangeCodexFeatures({ ...props.codexFeatures, responsesWebsocketsV2: checked });
                }}
              />
              supports_websockets / responses_websockets_v2
            </label>
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={props.codexFeatures.apiKeyModelDiscovery ?? true}
                onChange={(event) => props.onChangeCodexFeatures({ ...props.codexFeatures, apiKeyModelDiscovery: event.target.checked })}
              />
              api_key_model_discovery
            </label>
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={props.codexFeatures.goals ?? true}
                onChange={(event) => props.onChangeCodexFeatures({ ...props.codexFeatures, goals: event.target.checked })}
              />
              goals
            </label>
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={props.codexFeatures.imageGeneration ?? true}
                onChange={(event) => props.onChangeCodexFeatures({ ...props.codexFeatures, imageGeneration: event.target.checked })}
              />
              image_generation
            </label>
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={props.codexFeatures.sandboxNetworkAccess ?? true}
                onChange={(event) => props.onChangeCodexFeatures({ ...props.codexFeatures, sandboxNetworkAccess: event.target.checked })}
              />
              sandbox network_access
            </label>
          </div>
        </div>
      )}

      <div className="custom-api-headers-section">
        <span className="custom-api-models-title">
          自定义 HTTP Headers（加密保存，如 <code>x-openai-actor-authorization</code>）
          {props.existingHeaderNames.length > 0 && !props.headers.length && !props.clearHeaders && (
            <> · 已保存：{props.existingHeaderNames.join(", ")}</>
          )}
        </span>
        <div className="custom-api-model-add">
          <input
            value={newKey}
            onChange={(event) => setNewKey(event.target.value)}
            placeholder="Header 名称，如 x-openai-actor-authorization"
          />
          <input
            value={newVal}
            onChange={(event) => setNewVal(event.target.value)}
            placeholder="Header 值"
          />
          <button type="button" className="button button-secondary button-small" onClick={addHeader} disabled={!newKey.trim()}>
            <Plus size={13} />添加
          </button>
        </div>
        {props.headers.length > 0 && (
          <div className="custom-api-model-chips">
            {props.headers.map((entry) => (
              <span key={entry.key} className="badge custom-api-model-chip">
                <code>{entry.key}</code>
                <button
                  type="button"
                  onClick={() => props.onChangeHeaders(props.headers.filter((item) => item.key !== entry.key))}
                  aria-label={`移除 ${entry.key}`}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        {props.existingHeaderNames.length > 0 && (
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={props.clearHeaders}
              onChange={(event) => {
                props.onChangeClearHeaders(event.target.checked);
                if (event.target.checked) props.onChangeHeaders([]);
              }}
            />
            清除已保存的自定义 Headers
          </label>
        )}
      </div>
    </div>
  );
}
