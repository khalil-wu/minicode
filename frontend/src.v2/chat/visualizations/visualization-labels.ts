export interface VisualizationLabels {
  loading: string;
  frame: string;
  preview: string;
  closePreview: string;
  close: string;
  closeDialog: string;
  expand: string;
  error: string;
  reload: string;
  fix: string;
  fixPrompt: (file: string, error: string) => string;
  followUpTitle: string;
  followUpDescription: string;
  prompt: string;
  viewState: string;
  stateTitle: string;
  stateDescription: string;
  stateJson: string;
  invalidState: string;
  reset: string;
  back: string;
  apply: string;
  cancel: string;
  send: string;
  renderErrorTitle: string;
  tryAgain: string;
  copy?: string;
  copied?: string;
  copyAsImage?: string;
  copyAsImageSuccess?: string;
  copyAsImageFailed?: string;
  download?: string;
  downloadSuccess?: string;
  previousPreview?: string;
  nextPreview?: string;
  runtimeWarning?: string;
  viewDetails?: string;
  hideDetails?: string;
  designTweaksTitle?: string;
  annotationApplyChanges?: string;
  clearChanges?: string;
}

/** Native component default messages; translated labels are supplied by the owner. */
export const nativeVisualizationEnglishLabels: VisualizationLabels = {
  loading: "Loading visualization", frame: "Interactive visualization", preview: "Visualization preview",
  closePreview: "Close visualization preview", close: "Close", closeDialog: "Close dialog", expand: "Expand visualization",
  error: "An error occurred inside the visualization", reload: "Reload", fix: "Ask MiniCode to fix it",
  fixPrompt: (file, error) => `Fix the inline visualization in ${file}. It failed with ${error}`,
  followUpTitle: "Send follow-up?", followUpDescription: "An app wants to send this prompt", prompt: "Prompt",
  viewState: "View widget state", stateTitle: "Widget state",
  stateDescription: "This JSON will be included with the prompt. Editing it won't change the widget.",
  stateJson: "Widget state JSON", invalidState: "Enter a valid JSON object under 32 KB",
  reset: "Reset", back: "Back", apply: "Apply", cancel: "Cancel", send: "Send",
  renderErrorTitle: "Markdown couldn't render", tryAgain: "Try again",
  copy: "Copy code", copied: "Copied", copyAsImage: "Copy as image",
  copyAsImageSuccess: "Copied visualization as image", copyAsImageFailed: "Could not copy visualization as image",
  download: "Download", downloadSuccess: "Downloaded visualization",
  previousPreview: "Previous visualization", nextPreview: "Next visualization",
  runtimeWarning: "Runtime warning", viewDetails: "View details", hideDetails: "Hide details",
  designTweaksTitle: "Design tweaks", annotationApplyChanges: "Apply changes", clearChanges: "Clear",
};

export const nativeVisualizationChineseLabels: VisualizationLabels = {
  loading: "正在加载可视化内容", frame: "交互式可视化内容", preview: "可视化内容预览",
  closePreview: "关闭可视化内容预览", close: "关闭", closeDialog: "关闭对话框", expand: "展开可视化内容",
  error: "可视化内容中发生错误", reload: "重新加载", fix: "让 MiniCode 修复",
  fixPrompt: (file, error) => `修复 ${file} 中的内联可视化内容。它因 ${error} 而失败`,
  followUpTitle: "发送后续消息？", followUpDescription: "应用想发送此提示词", prompt: "提示词",
  viewState: "查看组件状态", stateTitle: "组件状态",
  stateDescription: "此 JSON 将随提示词一起发送。编辑它不会更改组件。",
  stateJson: "组件状态 JSON", invalidState: "请输入小于 32 KB 的有效 JSON 对象",
  reset: "重置", back: "返回", apply: "应用", cancel: "取消", send: "发送",
  renderErrorTitle: "无法呈现 Markdown", tryAgain: "重试",
  copy: "复制代码", copied: "已复制", copyAsImage: "复制为图片",
  copyAsImageSuccess: "已将可视化内容复制为图片", copyAsImageFailed: "无法将可视化内容复制为图片",
  download: "下载", downloadSuccess: "已下载可视化内容",
  previousPreview: "上一个可视化内容", nextPreview: "下一个可视化内容",
  runtimeWarning: "运行时警告", viewDetails: "查看详情", hideDetails: "收起详情",
  designTweaksTitle: "设计微调变更", annotationApplyChanges: "应用变更", clearChanges: "清空",
};

export const nativeVisualizationLabelsForLocale = (locale: string): VisualizationLabels =>
  locale.startsWith("zh") ? nativeVisualizationChineseLabels : nativeVisualizationEnglishLabels;
