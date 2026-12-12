import { useState } from "react";
import { Plus, Puzzle, Sparkles, Trash2 } from "lucide-react";
import { useBeautificationPlugins, type MascotState } from "../../plugins";

const PREVIEW_STATES: readonly { id: MascotState; label: string }[] = [
  { id: "idle", label: "待机 idle" },
  { id: "thinking", label: "思考 thinking" },
  { id: "sleeping", label: "休眠 sleeping" },
];

const SAMPLE_MANIFEST = JSON.stringify(
  {
    id: "custom.my-mascot-pack",
    name: "自定义模型挂件包",
    version: "1.0.0",
    description: "按模型 ID 正则匹配展示自定义虚拟形象",
    rules: [
      {
        pattern: "llama|meta",
        mascot: {
          characterId: "llama-chan",
          name: "Llama 娘",
          title: "Meta · 自定义形象",
          imageUrl: "https://example.com/llama-chibi.png",
          accentColor: "#3b82f6",
          idleGreeting: "自定义插件生效中！",
          workingLine: "正在推理中…",
          clickLines: ["你好呀！", "这是来自自定义美化插件的台词～"],
        },
      },
    ],
  },
  null,
  2,
);

export default function PluginSettings() {
  const { plugins, setEnabled, importManifest, removeCustom } = useBeautificationPlugins();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<MascotState>("idle");
  const [importOpen, setImportOpen] = useState(false);
  const [manifestText, setManifestText] = useState("");
  const [error, setError] = useState("");

  function handleImport() {
    setError("");
    try {
      importManifest(manifestText);
      setManifestText("");
      setImportOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导入插件失败");
    }
  }

  return (
    <section className="plugin-settings" aria-labelledby="beautification-plugins-heading">
      <div className="plugin-settings-head">
        <h4 id="beautification-plugins-heading">
          <Puzzle size={15} aria-hidden="true" />
          美化插件
        </h4>
        <button
          type="button"
          className="button button-small button-secondary"
          onClick={() => {
            setImportOpen((open) => !open);
            setError("");
          }}
        >
          <Plus size={13} aria-hidden="true" />
          {importOpen ? "收起导入" : "导入插件"}
        </button>
      </div>
      <p className="plugin-settings-desc">
        切换不同 AI 模型时，已启用的美化插件会读取模型详细信息并展示对应的 Q 版虚拟形象挂件：新对话位于屏幕中央，进行中的对话停靠在底部并融合上下文窗口进度条。
      </p>

      <div className="plugin-card-list">
        {plugins.map(({ plugin, enabled, custom }) => {
          const hasGallery = Boolean(plugin.previewCharacters?.length);
          const expanded = expandedId === plugin.id;
          return (
            <div key={plugin.id} className={`plugin-card${enabled ? " is-enabled" : ""}`}>
              <div className="plugin-card-top">
                <div>
                  <div className="plugin-card-title">
                    <span>{plugin.name}</span>
                    <span className="plugin-badge">v{plugin.version}</span>
                    {plugin.builtin && (
                      <span className="plugin-badge plugin-badge-builtin">
                        {plugin.defaultEnabled ? "内置 · 默认启用" : "内置"}
                      </span>
                    )}
                    {custom && <span className="plugin-badge">自定义</span>}
                  </div>
                  <p className="plugin-card-desc">{plugin.description}</p>
                </div>
                <div className="plugin-card-actions">
                  {custom && (
                    <button
                      type="button"
                      className="icon-button"
                      title="删除自定义插件"
                      aria-label={`删除 ${plugin.name}`}
                      onClick={() => removeCustom(plugin.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={enabled}
                    aria-label={`${enabled ? "禁用" : "启用"} ${plugin.name}`}
                    className={`plugin-toggle${enabled ? " is-on" : ""}`}
                    onClick={() => setEnabled(plugin.id, !enabled)}
                  >
                    <span className="plugin-toggle-thumb" />
                  </button>
                </div>
              </div>
              {hasGallery && (
                <>
                  <button
                    type="button"
                    className="plugin-gallery-toggle"
                    onClick={() => setExpandedId(expanded ? null : plugin.id)}
                  >
                    {expanded ? "收起角色图鉴" : `查看已收录形象（${plugin.previewCharacters!.length} 位）`}
                  </button>
                  {expanded && (
                    <>
                      <div className="plugin-state-preview-bar" role="group" aria-label="预览状态动作">
                        <span>状态动作预览：</span>
                        {PREVIEW_STATES.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className={`plugin-state-pill${previewState === item.id ? " is-active" : ""}`}
                            onClick={() => setPreviewState(item.id)}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                      <div className={`plugin-gallery state-${previewState}`}>
                        {plugin.previewCharacters!.map((character) => (
                          <div key={character.id} className="plugin-gallery-item">
                            <span className="plugin-gallery-figure">
                              <img src={character.imageUrl} alt={character.name} loading="lazy" />
                              {previewState === "thinking" && (
                                <span className="mascot-effect-dots" aria-hidden="true"><i /><i /><i /></span>
                              )}
                              {previewState === "sleeping" && (
                                <span className="mascot-effect-zzz" aria-hidden="true"><span>Z</span><span>z</span><span>z</span></span>
                              )}
                            </span>
                            <strong>{character.name}</strong>
                            <small>
                              {character.easterEgg && <Sparkles size={10} style={{ verticalAlign: "-1px", marginRight: 2 }} />}
                              {character.title}
                            </small>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>

      {importOpen && (
        <div className="plugin-import-box">
          <div className="plugin-import-actions">
            <strong style={{ fontSize: 12.5 }}>粘贴美化插件 JSON 清单</strong>
            <button
              type="button"
              className="button button-small button-ghost"
              onClick={() => setManifestText(SAMPLE_MANIFEST)}
            >
              填入示例模板
            </button>
          </div>
          <textarea
            value={manifestText}
            onChange={(event) => setManifestText(event.target.value)}
            placeholder="粘贴包含 id、name、rules 的插件 JSON…"
            aria-label="自定义美化插件 JSON"
          />
          <div className="plugin-import-actions">
            <button
              type="button"
              className="button button-small button-primary"
              disabled={!manifestText.trim()}
              onClick={handleImport}
            >
              安装并启用
            </button>
            <button
              type="button"
              className="button button-small button-ghost"
              onClick={() => {
                setImportOpen(false);
                setError("");
              }}
            >
              取消
            </button>
          </div>
          {error && <p className="plugin-import-error" role="alert">{error}</p>}
        </div>
      )}
    </section>
  );
}
