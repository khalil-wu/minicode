import { useI18n } from "../i18n";
import { useState } from "react";
import type { ReactNode } from "react";
import { ChevronDown, Plus, RotateCcw, Trash2 } from "../lib/icons";
import { useAppStore } from "../stores";
import { SelectMenu } from "../components/SelectMenu";
import { defaultWorkbenchPreferences, type CodeSnippet, type WorkbenchPreferences } from "../lib/workbench-preferences";

// Mirrors all 33 languages registered by editorSnippets.ts (editorLanguages.ts) plus "*" global scope,
// kept local to avoid pulling Monaco language loaders into settings chunks.
const SNIPPET_LANGUAGE_OPTIONS = [
  { id: "*", label: "* (All languages)" },
  { id: "plaintext", label: "plaintext" },
  { id: "c", label: "c" },
  { id: "cpp", label: "cpp" },
  { id: "csharp", label: "csharp" },
  { id: "typescript", label: "typescript" },
  { id: "javascript", label: "javascript" },
  { id: "python", label: "python" },
  { id: "rust", label: "rust" },
  { id: "go", label: "go" },
  { id: "java", label: "java" },
  { id: "kotlin", label: "kotlin" },
  { id: "swift", label: "swift" },
  { id: "ruby", label: "ruby" },
  { id: "php", label: "php" },
  { id: "sql", label: "sql" },
  { id: "shell", label: "shell" },
  { id: "powershell", label: "powershell" },
  { id: "dockerfile", label: "dockerfile" },
  { id: "html", label: "html" },
  { id: "xml", label: "xml" },
  { id: "css", label: "css" },
  { id: "scss", label: "scss" },
  { id: "less", label: "less" },
  { id: "json", label: "json" },
  { id: "yaml", label: "yaml" },
  { id: "graphql", label: "graphql" },
  { id: "ini", label: "ini" },
  { id: "markdown", label: "markdown" },
  { id: "toml", label: "toml" },
  { id: "makefile", label: "makefile" },
  { id: "diff", label: "diff" },
  { id: "vue", label: "vue" },
  { id: "svelte", label: "svelte" },
] as const;

export function EditorPreferencesSettings({ children, canReset = false, resetting = false, onReset }: { children: ReactNode; canReset?: boolean; resetting?: boolean; onReset?: () => void | Promise<void> }) {
  const { t, locale } = useI18n();
  const preferences = useAppStore((state) => state.workbenchPreferences);
  const update = useAppStore((state) => state.setWorkbenchPreferences);
  const models = useAppStore((state) => state.availableModels);
  const usage = useAppStore((state) => state.inlineCompletionUsage);
  const [snippet, setSnippet] = useState<CodeSnippet>({ id: "", language: "typescript", prefix: "", body: "", description: "" });
  const [saveFailed, setSaveFailed] = useState(false);
  const save = (patch: Partial<WorkbenchPreferences>) => {
    const saved = update(patch);
    setSaveFailed(!saved);
    return saved;
  };
  return <div className="settings-appearance-advanced-shell" style={{ position: "relative" }}>
    <details className="settings-appearance-advanced" data-settings-anchor="editor-advanced">
      <summary className="settings-appearance-advanced-trigger" style={{ width: "fit-content" }}><span>{t("高级")}<ChevronDown size={15} aria-hidden="true" /></span></summary>
      <div className="settings-appearance-advanced-body">
    {children}
    {saveFailed && <p role="alert" className="settings-inline-error">{t("无法保存编辑器设置，请检查存储空间后重试。")}</p>}
    <section className="settings-group">
      <h3 className="settings-group-title">{t("AI 代码预测")}</h3>
      <div className="settings-card">
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("行内预测")}</div><p className="settings-row-description">{t("暂停输入后，使用所选模型补全光标附近代码。Tab 接受，Esc 取消。")}</p></div>
          <button className="settings-toggle" type="button" role="switch" aria-label={t("AI 行内预测")} aria-checked={preferences.aiEnabled} data-active={preferences.aiEnabled} onClick={() => save({ aiEnabled: !preferences.aiEnabled })}><span /></button></div>
        <label className="settings-row"><span className="settings-row-title">{t("预测模型")}</span><SelectMenu ariaLabel={t("预测模型")} className="settings-select" align="end" value={preferences.aiModel} onValueChange={(value) => save({ aiModel: value, aiProvider: value ? useAppStore.getState().currentProviderId || useAppStore.getState().currentProvider : "" })}>
          <option value="">{t("跟随对话模型")}</option>{[...new Set([...models, preferences.aiModel].filter(Boolean))].map((model) => <option key={model} value={model}>{model}</option>)}</SelectMenu></label>
        <label className="settings-row"><span className="settings-row-title">{t("每次最大输出")}</span><SelectMenu ariaLabel={t("预测输出上限")} className="settings-select" align="end" value={String(preferences.aiMaxTokens)} onValueChange={(value) => save({ aiMaxTokens: Number(value) })}>{[64, 128, 256, 512].map((size) => <option key={size} value={size}>{size} tokens</option>)}</SelectMenu></label>
        <div className="settings-row-description">{t("本次应用运行：{requests} 次请求 · 输入 {input} / 输出 {output} tokens。代码按需发送到所选模型服务。", { requests: usage.requests, input: usage.inputTokens, output: usage.outputTokens })}</div>
        {usage.lastError && <p role="alert" className="settings-inline-error">{usage.lastError}</p>}
      </div>
    </section>
    <section className="settings-group">
      <h3 className="settings-group-title" data-settings-anchor="workbench.editor">{t("编辑器")}</h3>
      <div className="settings-card">
        <label className="settings-row"><span className="settings-row-title">{t("自动保存")}</span><SelectMenu ariaLabel={t("自动保存")} className="settings-select" align="end" value={preferences.autoSave} onValueChange={(value) => save({ autoSave: value as WorkbenchPreferences["autoSave"] })}>
          <option value="off">{t("已关闭")}</option>
          <option value="afterDelay">{t("延迟自动保存")}</option>
          <option value="onFocusChange">{t("失焦时自动保存")}</option>
        </SelectMenu></label>
        {preferences.autoSave === "afterDelay" && (
          <label className="settings-row"><span className="settings-row-title">{t("自动保存延迟")}</span><SelectMenu ariaLabel={t("自动保存延迟")} className="settings-select" align="end" value={String(preferences.autoSaveDelay)} onValueChange={(value) => save({ autoSaveDelay: Number(value) })}>{[500, 1000, 2000, 5000].map((ms) => <option key={ms} value={ms}>{ms} ms</option>)}</SelectMenu></label>
        )}
        <label className="settings-row"><span className="settings-row-title">{t("缩进宽度")}</span><SelectMenu ariaLabel={t("缩进宽度")} className="settings-select" align="end" value={String(preferences.tabSize)} onValueChange={(value) => save({ tabSize: Number(value) })}>{[2, 4, 8].map((size) => <option key={size} value={size}>{t("{count} 个字符", { count: size })}</option>)}</SelectMenu></label>
        <label className="settings-row"><span className="settings-row-title">{t("参考标尺列")}</span><SelectMenu ariaLabel={t("参考标尺列")} className="settings-select" align="end" value={preferences.rulers.join(",")} onValueChange={(value) => save({ rulers: value ? value.split(",").map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0) : [] })}>
          <option value="">{t("已关闭")}</option>
          <option value="80">{t("80 列")}</option>
          <option value="100">{t("100 列")}</option>
          <option value="120">{t("120 列")}</option>
          <option value="80,120">{t("80, 120 列")}</option>
          {preferences.rulers.length > 0 && !["80", "100", "120", "80,120"].includes(preferences.rulers.join(",")) && (
            <option value={preferences.rulers.join(",")}>{preferences.rulers.join(", ")}</option>
          )}
        </SelectMenu></label>
        <label className="settings-row"><span className="settings-row-title">{t("行高比例")}</span><SelectMenu ariaLabel={t("行高比例")} className="settings-select" align="end" value={String(preferences.lineHeightRatio)} onValueChange={(value) => save({ lineHeightRatio: Number(value) })}><option value="0">{t("默认")}</option>{[1.4, 1.5, 1.55, 1.6, 1.8, 2.0].map((ratio) => <option key={ratio} value={ratio}>{ratio}×</option>)}</SelectMenu></label>
        <label className="settings-row"><span className="settings-row-title">{t("渲染空白字符")}</span><SelectMenu ariaLabel={t("渲染空白字符")} className="settings-select" align="end" value={preferences.renderWhitespace} onValueChange={(value) => save({ renderWhitespace: value as WorkbenchPreferences["renderWhitespace"] })}>
          <option value="none">{t("无")}</option>
          <option value="boundary">{t("边界")}</option>
          <option value="selection">{t("选区")}</option>
          <option value="trailing">{t("尾随")}</option>
          <option value="all">{t("全部")}</option>
        </SelectMenu></label>
        {([["insertSpaces", t("使用空格缩进")], ["detectIndentation", t("自动检测文件缩进")], ["formatOnSave", t("保存时格式化")], ["wordWrap", t("自动换行")], ["minimap", t("代码缩略图")],
          ["lineNumbers", t("显示行号")], ["stickyScroll", t("固定作用域标题")], ["previewTabs", t("单击文件时使用预览标签")],
          ["inlayHints", t("行内类型与参数提示")], ["linkedEditing", t("HTML/JSX 联动标签编辑")], ["fontLigatures", t("字体连字")], ["scrollBeyondLastLine", t("允许滚动超过末行")],
          ["columnSelection", t("列选择模式")], ["gitBlameInline", t("行内 Git Blame")], ["terminalCopyOnSelect", t("终端选中自动复制")]] as const).map(([key, label]) =>
          <div className="settings-row" key={key}><span className="settings-row-title">{label}</span><button type="button" className="settings-toggle" role="switch" aria-label={label}
            aria-checked={preferences[key]} data-active={preferences[key]} onClick={() => save({ [key]: !preferences[key] })}><span /></button></div>)}
      </div>
      <details className="settings-detail-block"><summary>{t("自定义代码模板 · {count}", { count: preferences.snippets.length })}</summary>
        <p className="settings-section-description">{t("输入前缀后选择模板，Tab 跳到下一处占位。支持 $1、$2 和 $0。")}</p>
        {preferences.snippets.map((item) => <div className="settings-row" key={item.id}><span>{item.prefix}<small> · {item.language} · {item.description}</small></span><button type="button" className="settings-icon-button" aria-label={t("删除模板 {name}", { name: item.prefix })} onClick={() => save({ snippets: preferences.snippets.filter((entry) => entry.id !== item.id) })}><Trash2 size={14} /></button></div>)}
        <form className="settings-snippet-form" onSubmit={(event) => {
          event.preventDefault();
          const trimmedPrefix = snippet.prefix.trim();
          if (!trimmedPrefix) return;
          if (!save({ snippets: [...preferences.snippets, { ...snippet, prefix: trimmedPrefix, description: snippet.description.trim(), id: crypto.randomUUID() }] })) return;
          setSnippet({ ...snippet, prefix: "", body: "", description: "" });
        }}>
          <SelectMenu ariaLabel={t("模板语言")} value={snippet.language} onValueChange={(value) => setSnippet({ ...snippet, language: value })}>
            {SNIPPET_LANGUAGE_OPTIONS.map((language) => (
              <option key={language.id} value={language.id}>{language.id === "*" ? (locale === "en-US" ? "All languages (*)" : "所有语言 (*)") : language.label}</option>
            ))}
          </SelectMenu>
          <input aria-label={t("模板前缀")} required placeholder={t("触发前缀")} value={snippet.prefix} onChange={(event) => setSnippet({ ...snippet, prefix: event.target.value })} />
          <input aria-label={t("模板说明")} placeholder={t("说明")} value={snippet.description} onChange={(event) => setSnippet({ ...snippet, description: event.target.value })} />
          <textarea aria-label={t("模板正文")} required rows={4} placeholder={t("输入代码和 $1 占位")} value={snippet.body} onChange={(event) => setSnippet({ ...snippet, body: event.target.value })} />
          <button type="submit" className="settings-action-button"><Plus size={14} />{t("添加模板")}</button>
        </form>
      </details>
      <div className="settings-preferences-actions"><button type="button" className="settings-action-button" onClick={() => {
        const keys = ["wordWrap", "minimap", "tabSize", "insertSpaces", "detectIndentation", "inlayHints", "linkedEditing", "fontLigatures", "lineHeightRatio", "renderWhitespace", "scrollBeyondLastLine", "autoSave", "autoSaveDelay", "formatOnSave", "lineNumbers", "stickyScroll", "previewTabs", "rulers", "columnSelection", "gitBlameInline", "terminalCopyOnSelect"] as const;
        save(Object.fromEntries(keys.map((key) => [key, defaultWorkbenchPreferences[key]])));
      }}><RotateCcw size={14} />{t("恢复编辑器默认设置")}</button></div>
    </section>
      </div>
    </details>
    {canReset && <button type="button" className="appearance-reset-advanced" style={{ position: "absolute", top: 0, right: 0, padding: "6px 0" }} disabled={resetting} onClick={() => onReset?.()}>{t("重置为默认设置")}</button>}
  </div>;
}
