import { useMemo, useState, type KeyboardEvent } from "react";
import { RefreshCw, Search, Trash2 } from "lucide-react";
import {
  CONTEXT_WINDOW_TIERS,
  DEFAULT_USER_API_CONTEXT_WINDOW,
  formatContextWindow,
  inferKnownModelContextWindow,
} from "../../modelContextWindow";
import type { UserApiModelConfig } from "../../types";

interface Props {
  models: UserApiModelConfig[];
  onChange: (next: UserApiModelConfig[]) => void;
  onProbe: () => Promise<void>;
  probing: boolean;
  canProbe: boolean;
  busy: boolean;
}

const standardTierSet = new Set<number>(CONTEXT_WINDOW_TIERS.map((tier) => tier.value));

function ContextWindowSelect({
  modelId,
  value,
  disabled,
  onChange,
}: {
  modelId: string;
  value?: number;
  disabled?: boolean;
  onChange: (next?: number) => void;
}) {
  const inferred = inferKnownModelContextWindow(modelId) ?? DEFAULT_USER_API_CONTEXT_WINDOW;
  const hasCustomValue = typeof value === "number" && value > 0 && !standardTierSet.has(value);
  return (
    <select
      className="custom-api-ctx-select"
      value={value && value > 0 ? String(value) : ""}
      disabled={disabled}
      aria-label={`${modelId || "新模型"} 最大上下文窗口`}
      title="模型支持的最大上下文窗口（系统始终按此上限运行）"
      onChange={(event) => {
        const raw = event.target.value;
        onChange(raw ? Number(raw) : undefined);
      }}
    >
      <option value="">自动 ({formatContextWindow(inferred)})</option>
      {hasCustomValue && (
        <option value={String(value)}>
          {formatContextWindow(value)} ({value.toLocaleString()})
        </option>
      )}
      {CONTEXT_WINDOW_TIERS.map((tier) => (
        <option key={tier.value} value={String(tier.value)}>
          {tier.label}
        </option>
      ))}
    </select>
  );
}

export default function CustomApiModelEditor({
  models,
  onChange,
  onProbe,
  probing,
  canProbe,
  busy,
}: Props) {
  const [newModelId, setNewModelId] = useState("");
  const [newModelName, setNewModelName] = useState("");
  const [newModelReasoning, setNewModelReasoning] = useState(false);
  const [newModelContextWindow, setNewModelContextWindow] = useState<number | undefined>(undefined);
  const [filterText, setFilterText] = useState("");

  const filteredModels = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    if (!query) return models;
    return models.filter(
      (item) =>
        item.id.toLowerCase().includes(query)
        || (item.name?.toLowerCase().includes(query) ?? false),
    );
  }, [models, filterText]);

  function addModel() {
    const id = newModelId.trim();
    if (!id) return;
    if (models.some((item) => item.id === id)) return;
    onChange([
      ...models,
      {
        id,
        ...(newModelName.trim() ? { name: newModelName.trim() } : {}),
        reasoning: newModelReasoning,
        input: ["text"],
        ...(newModelContextWindow ? { contextWindow: newModelContextWindow } : {}),
      },
    ]);
    setNewModelId("");
    setNewModelName("");
    setNewModelReasoning(false);
    setNewModelContextWindow(undefined);
  }

  function handleAddKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      addModel();
    }
  }

  function updateModel(id: string, patch: Partial<UserApiModelConfig>) {
    onChange(
      models.map((item) => {
        if (item.id !== id) return item;
        const next: UserApiModelConfig = { ...item, ...patch };
        if (!next.name?.trim()) delete next.name;
        if (!next.contextWindow || next.contextWindow <= 0) delete next.contextWindow;
        return next;
      }),
    );
  }

  function removeModel(id: string) {
    onChange(models.filter((item) => item.id !== id));
  }

  return (
    <div className="custom-api-models-editor">
      <div className="custom-api-models-header">
        <span className="custom-api-models-title">
          模型列表（{models.length} 个；可先探测再编辑，系统始终使用所设最大上下文窗口）
        </span>
        <div className="custom-api-models-toolbar">
          <button
            type="button"
            className="button button-secondary button-small"
            disabled={busy || probing || !canProbe}
            onClick={() => void onProbe()}
            title="从上游 /models 探测模型并合并到当前列表，保留已有模型的自定义设置"
          >
            <RefreshCw size={12} className={probing ? "spin" : ""} />
            {probing ? "探测中…" : "探测上游模型"}
          </button>
          {models.length > 0 && (
            <button
              type="button"
              className="button button-ghost button-small"
              disabled={busy || probing}
              onClick={() => {
                if (models.length > 5 && !window.confirm(`确定清空当前列表中的 ${models.length} 个模型吗？`)) return;
                onChange([]);
                setFilterText("");
              }}
            >
              清空
            </button>
          )}
        </div>
      </div>

      <div className="custom-api-model-add">
        <input
          value={newModelId}
          onChange={(event) => setNewModelId(event.target.value)}
          onKeyDown={handleAddKeyDown}
          placeholder="模型 ID，如 glm-5.4 / deepseek-v4.1-flash"
          disabled={busy}
        />
        <input
          value={newModelName}
          onChange={(event) => setNewModelName(event.target.value)}
          onKeyDown={handleAddKeyDown}
          placeholder="显示名（可选）"
          disabled={busy}
        />
        <ContextWindowSelect
          modelId={newModelId}
          value={newModelContextWindow}
          disabled={busy}
          onChange={setNewModelContextWindow}
        />
        <label className="checkbox-inline">
          <input
            type="checkbox"
            checked={newModelReasoning}
            disabled={busy}
            onChange={(event) => setNewModelReasoning(event.target.checked)}
          />
          思考
        </label>
        <button
          type="button"
          className="button button-secondary button-small"
          disabled={busy || !newModelId.trim()}
          onClick={addModel}
        >
          添加
        </button>
      </div>

      {models.length > 8 && (
        <div className="custom-api-model-filter">
          <Search size={13} />
          <input
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
            placeholder={`筛选模型（共 ${models.length} 个）`}
          />
          {filterText.trim() && (
            <span className="custom-api-model-filter-count">
              {filteredModels.length} / {models.length}
            </span>
          )}
        </div>
      )}

      {models.length === 0 ? (
        <p className="custom-api-models-empty">
          尚未配置模型。填写 Base URL 后可点击「探测上游模型」拉取并继续编辑，或直接手动添加。
        </p>
      ) : (
        <div className="custom-api-model-list">
          {filteredModels.map((model) => (
            <div key={model.id} className="custom-api-model-row">
              <code className="custom-api-model-id" title={model.id}>{model.id}</code>
              <input
                className="custom-api-model-name"
                value={model.name && model.name !== model.id ? model.name : ""}
                placeholder="显示名"
                disabled={busy}
                aria-label={`${model.id} 显示名`}
                onChange={(event) => updateModel(model.id, { name: event.target.value })}
              />
              <ContextWindowSelect
                modelId={model.id}
                value={model.contextWindow}
                disabled={busy}
                onChange={(contextWindow) => updateModel(model.id, { contextWindow })}
              />
              <label className="checkbox-inline">
                <input
                  type="checkbox"
                  checked={Boolean(model.reasoning)}
                  disabled={busy}
                  onChange={(event) => updateModel(model.id, { reasoning: event.target.checked })}
                />
                思考
              </label>
              <button
                type="button"
                className="custom-api-model-remove"
                disabled={busy}
                onClick={() => removeModel(model.id)}
                aria-label={`移除 ${model.id}`}
                title="移除模型"
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
