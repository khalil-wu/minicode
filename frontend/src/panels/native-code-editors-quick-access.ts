/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed BaseEditorQuickAccessProvider / ActiveGroupEditorsByMostRecentlyUsed
 * provider (7054282..7056840), using the shipped native QuickAccess controller. */
import { PickerQuickAccessProvider } from "monaco-editor/platform/quickinput/browser/pickerQuickAccess.js";
import { Extensions } from "monaco-editor/platform/quickinput/common/quickAccess.js";
import { Registry } from "monaco-editor/platform/registry/common/platform.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IModelService } from "monaco-editor/editor/common/services/model.js";
import { ILanguageService } from "monaco-editor/editor/common/languages/language.js";
import { getIconClasses } from "monaco-editor/editor/common/services/getIconClasses.js";
import { prepareQuery } from "monaco-editor/base/common/fuzzyScorer.js";
import { scoreItemFuzzy, compareItemsByFuzzyScore } from "./native-code-editor-fuzzy-scorer";
import { nativeCodeEditorGroupsServiceId, type NativeCodeEditorGroupsService } from "./native-code-editor-groups-service";

const itemAccessor = { getItemLabel: (item: any) => item.label, getItemDescription: (item: any) => item.description, getItemPath: (item: any) => item.resource?.fsPath };
export class ActiveGroupEditorsQuickAccessProvider extends PickerQuickAccessProvider {
  static readonly PREFIX = "edt active ";
  private scorerCache = Object.create(null);
  constructor(private readonly editorGroupService: NativeCodeEditorGroupsService) {
    super(ActiveGroupEditorsQuickAccessProvider.PREFIX, { canAcceptInBackground: true, noResultsPick: { label: editorGroupService.owner.locale() === "en-US" ? "No matching editors" : "没有匹配的编辑器", groupId: -1 } });
  }
  override provide(picker: any, token: any) {
    if (!picker.quickNavigate) this.scorerCache = Object.create(null);
    return super.provide(picker, token);
  }
  override _getPicks(filter: string) {
    const query = prepareQuery(filter), groups = this.editorGroupService;
    let items = this.doGetEditorPickItems().filter((item: any) => {
      if (!query.normalized) return true;
      const score = scoreItemFuzzy(item, query, true, itemAccessor, this.scorerCache);
      if (!score.score) return false;
      item.highlights = { label: score.labelMatch, description: score.descriptionMatch }; return true;
    });
    if (query.normalized) {
      const order = groups.getGroups(2).map(group => group.id);
      items.sort((a: any, b: any) => a.groupId !== b.groupId ? order.indexOf(a.groupId) - order.indexOf(b.groupId) : compareItemsByFuzzyScore(a, b, query, true, itemAccessor, this.scorerCache));
    }
    if (groups.count <= 1) return items;
    const result: any[] = []; let groupId: string | undefined;
    for (const item of items) { if (groupId !== item.groupId) { const group = groups.getGroup(item.groupId); if (group) result.push({ type: "separator", label: group.label }); groupId = item.groupId; } result.push(item); }
    return result;
  }
  private doGetEditorPickItems() {
    const groups = this.editorGroupService, group = groups.activeGroup, en = groups.owner.locale() === "en-US";
    const model = StandaloneServices.get(IModelService), languages = StandaloneServices.get(ILanguageService);
    return group.getEditors(0).map(editor => {
      const dirty = editor.isDirty() && !editor.isSaving(), description = editor.getDescription();
      const label = editor.getName(), aria = description ? `${label} ${description}` : label;
      const resource = editor.resource;
      return { groupId: group.id, resource, label, description,
        ariaLabel: `${aria}${dirty ? en ? ", unsaved changes" : "，未保存的更改" : ""}`,
        iconClasses: getIconClasses(model, languages, resource, undefined, editor.getIcon()).concat(editor.getLabelExtraClasses()),
        italic: !group.isPinned(editor),
        buttons: [{ iconClass: dirty ? "dirty-editor codicon codicon-close-dirty" : "codicon codicon-close", tooltip: en ? "Close Editor" : "关闭编辑器", alwaysVisible: dirty }],
        trigger: async () => { const owner = groups.getGroup(group.id); if (owner) { await owner.closeEditor(editor, { preserveFocus: true }); return !owner.contains(editor) ? 3 : 0; } return 0; },
        accept: (_keyMods: unknown, event: { inBackground: boolean }) => groups.getGroup(group.id)?.openEditor(editor, { preserveFocus: event.inBackground }),
      };
    });
  }
}
// The native instantiation service uses the same parameter decorator metadata.
nativeCodeEditorGroupsServiceId(ActiveGroupEditorsQuickAccessProvider, undefined, 0);
let registration: { dispose(): void } | undefined;
let registeredLocale = "";
export function registerNativeCodeEditorsQuickAccess(locale: string) {
  if (registration && registeredLocale === locale) return;
  registration?.dispose(); registeredLocale = locale;
  registration = Registry.as(Extensions.Quickaccess).registerQuickAccessProvider({ ctor: ActiveGroupEditorsQuickAccessProvider, prefix: ActiveGroupEditorsQuickAccessProvider.PREFIX, contextKey: "inEditorsPicker", placeholder: locale === "en-US" ? "Type the name of an editor to open it." : "键入编辑器名称以打开它。", helpEntries: [{ description: locale === "en-US" ? "Show Editors in Active Group by Most Recently Used" : "按最近使用顺序显示活动组中的编辑器" }] });
}
