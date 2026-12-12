import type { CSSProperties } from "react";
import { Check, Minus, Moon, Palette, Plus, RotateCcw, Sun, ZoomIn } from "lucide-react";
import { useClientZoom } from "../../client";
import {
  defaultThemePreferences,
  resolveTheme,
  themePresets,
  useTheme,
  type ThemeMode,
  type ThemePreset,
} from "../../theme";
import PluginSettings from "./PluginSettings";

const ZOOM_PRESETS = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;

function ThemePreview({ preset }: { preset: ThemePreset }) {
  const style = {
    "--preview-bg": preset.background,
    "--preview-accent": preset.accent,
    "--preview-ink": preset.mode === "dark" ? "#ffffff" : "#000000",
  } as CSSProperties;

  return (
    <span className="theme-preview" style={style} aria-hidden="true">
      <span className="theme-preview-sidebar">
        <i />
        <i />
        <i />
      </span>
      <span className="theme-preview-content">
        <i />
        <i />
        <span><i /><i /></span>
      </span>
    </span>
  );
}

export default function AppearanceSettings() {
  const { preferences, setPreferences, storageAvailable } = useTheme();
  const zoom = useClientZoom();
  const currentTheme = resolveTheme(preferences);
  const customTheme = resolveTheme({ ...preferences, presetId: "custom" });
  const customSelected = preferences.presetId === "custom";
  const zoomPercent = Math.round(zoom.level * 100);
  const zoomShortcutHint = zoom.platform === "macos" ? "⌘ + / - / 0" : "Ctrl + / - / 0";

  function changeCustomMode(mode: ThemeMode) {
    setPreferences((current) => ({
      ...current,
      presetId: "custom",
      customMode: mode,
      customBackground: customTheme.mode === mode
        ? current.customBackground
        : themePresets.find((preset) => preset.mode === mode)!.background,
    }));
  }

  return (
    <div className="appearance-settings">
      <div className="settings-section-heading">
        <Palette size={18} />
        <h3>外观与配色</h3>
      </div>
      <p className="appearance-description">
        {zoom.supported
          ? "选择适合你的工作环境的配色与客户端界面缩放，修改即时生效。"
          : "选择适合你的工作环境的配色，修改即时生效。"}
      </p>
      {zoom.supported && (
        <section className="appearance-zoom" aria-labelledby="client-zoom-heading">
          <div className="appearance-zoom-heading">
            <h4 id="client-zoom-heading">
              <ZoomIn size={15} aria-hidden="true" />
              界面缩放
            </h4>
            <span className="appearance-zoom-shortcut">快捷键 {zoomShortcutHint}</span>
          </div>
          <div className="appearance-zoom-controls">
            <div className="appearance-zoom-stepper" role="group" aria-label="调整界面缩放比例">
              <button
                type="button"
                className="button button-small button-secondary"
                onClick={zoom.zoomOut}
                disabled={zoom.level <= zoom.min + 0.005}
                aria-label="缩小"
                title="缩小"
              >
                <Minus size={14} aria-hidden="true" />
              </button>
              <span className="appearance-zoom-value" aria-live="polite">{zoomPercent}%</span>
              <button
                type="button"
                className="button button-small button-secondary"
                onClick={zoom.zoomIn}
                disabled={zoom.level >= zoom.max - 0.005}
                aria-label="放大"
                title="放大"
              >
                <Plus size={14} aria-hidden="true" />
              </button>
            </div>
            <button
              type="button"
              className="button button-small button-ghost"
              onClick={zoom.zoomReset}
              disabled={zoomPercent === 100}
            >
              <RotateCcw size={13} aria-hidden="true" />
              实际大小
            </button>
          </div>
          <div className="appearance-zoom-presets" role="group" aria-label="快捷缩放比例">
            {ZOOM_PRESETS.map((preset) => {
              const presetPercent = Math.round(preset * 100);
              const active = zoomPercent === presetPercent;
              return (
                <button
                  key={presetPercent}
                  type="button"
                  className={active ? "active" : ""}
                  aria-pressed={active}
                  onClick={() => zoom.setZoom(preset)}
                >
                  {presetPercent}%
                </button>
              );
            })}
          </div>
          <p className="appearance-hint">缩放将同步应用到全部已打开的客户端窗口并自动记住。</p>
        </section>
      )}
      <div className="appearance-current" role="status">
        <span className="appearance-color-dot" style={{ background: currentTheme.accent }} />
        <span>当前配色：{currentTheme.name}</span>
        <span>{currentTheme.mode === "dark" ? "深色" : "浅色"}</span>
      </div>

      {(["dark", "light"] as const).map((mode) => (
        <fieldset className="theme-group" key={mode}>
          <legend>
            {mode === "dark" ? <Moon size={15} /> : <Sun size={15} />}
            {mode === "dark" ? "深色方案" : "浅色方案"}
          </legend>
          <div className="theme-presets">
            {themePresets.filter((preset) => preset.mode === mode).map((preset) => {
              const selected = preferences.presetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`theme-preset${selected ? " selected" : ""}`}
                  aria-pressed={selected}
                  onClick={() => setPreferences((current) => ({ ...current, presetId: preset.id }))}
                >
                  <ThemePreview preset={preset} />
                  <span className="theme-preset-label">
                    <span>{preset.name}</span>
                    {selected && <Check size={15} aria-hidden="true" />}
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>
      ))}

      <section className={`appearance-custom${customSelected ? " selected" : ""}`} aria-labelledby="custom-theme-heading">
        <div className="appearance-custom-heading">
          <h4 id="custom-theme-heading">自定义配色</h4>
          <button
            className="button button-small button-secondary"
            type="button"
            aria-pressed={customSelected}
            onClick={() => setPreferences((current) => ({
              ...current,
              presetId: "custom",
            }))}
          >
            {customSelected && <Check size={14} />}
            {customSelected ? "正在使用" : "使用自定义"}
          </button>
        </div>
        <div className="appearance-mode" aria-label="自定义配色模式">
          {(["dark", "light"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={customTheme.mode === mode}
              className={customTheme.mode === mode ? "active" : ""}
              onClick={() => changeCustomMode(mode)}
            >
              {mode === "dark" ? <Moon size={14} /> : <Sun size={14} />}
              {mode === "dark" ? "深色" : "浅色"}
            </button>
          ))}
        </div>
        <div className="appearance-color-fields">
          {([
            ["customBackground", "背景色"],
            ["customAccent", "强调色"],
          ] as const).map(([key, label]) => (
            <label className="appearance-color-field" key={key}>
              <input
                type="color"
                aria-label={`自定义${label}`}
                value={preferences[key]}
                onChange={(event) => setPreferences((current) => ({
                  ...current,
                  presetId: "custom",
                  [key]: event.target.value,
                }))}
              />
              <span>{label}<code>{preferences[key].toUpperCase()}</code></span>
            </label>
          ))}
        </div>
        <p className="appearance-hint">文字和界面层次将自动适配所选颜色。</p>
      </section>

      <div className="appearance-footer">
        <span>{storageAvailable ? "已自动保存在当前浏览器" : "当前浏览器无法保存，刷新后将恢复默认"}</span>
        <button
          type="button"
          className="text-button"
          onClick={() => setPreferences(defaultThemePreferences)}
        >
          <RotateCcw size={13} />恢复默认
        </button>
      </div>

      <PluginSettings />
    </div>
  );
}
