import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../components/Button";
import { SelectMenu } from "../components/SelectMenu";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useI18n } from "../i18n";
import { ChevronLeft, Plus, Trash2 } from "../lib/icons";
import {
  defaultComputerUseMessagesPolicy,
  type ComputerUseMessagesPolicy,
  type ComputerUseMessagesRule,
  type MessagesDefaultPolicy,
  type MessagesPermissionRuleValue,
} from "../lib/workbench-preferences";
import { useAppStore } from "../stores";
import { showConfirm } from "./DialogService";
import "./ComputerUseSettings.css";

type FormatMessage = ReturnType<typeof useI18n>["formatMessage"];

const localize = (formatMessage: FormatMessage, id: string, defaultMessage: string, values?: Record<string, string | number>) =>
  formatMessage({ id, defaultMessage }, values).replaceAll("ChatGPT", "MiniCode");

const READ_DEFAULT_OPTIONS = [
  {
    value: "ask" as const,
    labelId: "settings.computerUse.messages.readAccess.askPerChat",
    labelDefault: "Ask by default",
    descriptionId: "settings.computerUse.messages.readAccess.askPerChatDescription",
    descriptionDefault: "Ask before reading chats without a saved choice",
    policyId: "settings.computerUse.messages.readAccess.policyAskPerChatDescription",
    policyDefault: "ChatGPT asks before reading chats without a saved choice to answer your requests",
  },
  {
    value: "allow" as const,
    labelId: "settings.computerUse.messages.readAccess.allowUnconfigured",
    labelDefault: "Allow by default",
    descriptionId: "settings.computerUse.messages.readAccess.allowUnconfiguredDescription",
    descriptionDefault: "Allow reading chats without a saved choice",
    policyId: "settings.computerUse.messages.readAccess.policyDescription",
    policyDefault: "ChatGPT can read chats without a saved choice to answer your requests",
  },
  {
    value: "allow_all" as const,
    labelId: "settings.computerUse.messages.readAccess.allowAll",
    labelDefault: "Allow all chats",
    descriptionId: "settings.computerUse.messages.readAccess.allowAllDescription",
    descriptionDefault: "Saved choices, including Never allow, don't apply",
    policyId: "settings.computerUse.messages.readAccess.policyOverridden",
    policyDefault: "ChatGPT can read all chats to answer your requests",
  },
];

const RULE_OPTIONS = [
  { value: "allow" as const, id: "settings.computerUse.messages.readAccess.alwaysAllow", defaultMessage: "Always allow" },
  { value: "ask" as const, id: "settings.computerUse.messages.readAccess.ask", defaultMessage: "Always ask" },
  { value: "never" as const, id: "settings.computerUse.messages.readAccess.alwaysDeny", defaultMessage: "Never allow" },
];

function AddChatDialog({ onCancel, onAdd }: {
  onCancel: () => void;
  onAdd: (contact: string, read: MessagesPermissionRuleValue) => void;
}) {
  const { formatMessage } = useI18n();
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEscapeKey(onCancel, true, dialogRef);
  const [contact, setContact] = useState("");
  const [read, setRead] = useState<MessagesPermissionRuleValue>("allow");
  const id = useId();
  const titleId = `${id}-title`;
  const descriptionId = `${id}-description`;
  const chatLabel = localize(formatMessage, "settings.computerUse.messages.readAccess.addDialog.chat", "Chat");
  const accessLabel = localize(formatMessage, "settings.computerUse.messages.readAccess.addDialog.access", "Read access");
  const chat = contact.trim();
  return createPortal(
    <div className="mc-dialog-backdrop mc-service-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <div
        ref={dialogRef}
        className="mc-dialog-panel mc-service-dialog-panel settings-computer-use-messages-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        data-testid="computer-use-messages-add-dialog"
        tabIndex={-1}
      >
        <div className="mc-service-dialog-title" id={titleId}>
          {localize(formatMessage, "settings.computerUse.messages.readAccess.addDialog.title", "Add a chat")}
        </div>
        <p className="mc-service-dialog-message" id={descriptionId}>
          {localize(formatMessage, "settings.computerUse.messages.readAccess.addDialog.description", "Choose whether ChatGPT can use messages from a specific chat to respond to your requests")}
        </p>
        <label className="settings-computer-use-messages-field">
          <span>{chatLabel}</span>
          <input
            className="settings-input"
            aria-label={chatLabel}
            autoFocus
            value={contact}
            onChange={(event) => setContact(event.target.value)}
          />
        </label>
        <div className="settings-computer-use-messages-field">
          <span>{accessLabel}</span>
          <SelectMenu
            ariaLabel={accessLabel}
            className="settings-select settings-select-regular"
            align="start"
            menuWidth={200}
            value={read}
            onValueChange={(value) => setRead(value === "allow" || value === "never" ? value : "ask")}
          >
            {RULE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {localize(formatMessage, option.id, option.defaultMessage)}
              </option>
            ))}
          </SelectMenu>
        </div>
        <div className="settings-computer-use-messages-dialog-actions">
          <button type="button" className="mc-dialog-btn" data-variant="ghost" onClick={onCancel}>
            {localize(formatMessage, "settings.computerUse.messages.readAccess.addDialog.cancel", "Cancel")}
          </button>
          <button
            type="button"
            className="mc-dialog-btn"
            data-variant="primary"
            disabled={!chat}
            onClick={() => { if (chat) onAdd(chat, read); }}
          >
            {localize(formatMessage, "settings.computerUse.messages.readAccess.addDialog.add", "Add")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Codex 26.1218.102019 Settings › Computer use › Messages
 * (401470.d297675e64.js + 210604.3d30f3a878.js, settings.computerUse.messages.*).
 * Local MiniCode persists the policy in workbenchPreferences.computerUseMessagesPolicy.
 */
export function ComputerUseMessagesSettings({ active = true, onBack }: { active?: boolean; onBack: () => void }) {
  const { formatMessage, locale } = useI18n();
  const isEn = locale === "en-US";
  const workbenchPreferences = useAppStore((state) => state.workbenchPreferences);
  const setWorkbenchPreferences = useAppStore((state) => state.setWorkbenchPreferences);
  const policy = workbenchPreferences.computerUseMessagesPolicy ?? defaultComputerUseMessagesPolicy;
  const rules = Array.isArray(policy.rules) ? policy.rules : [];
  const sendRules = rules.filter((rule) => rule.send === "allow");
  const [adding, setAdding] = useState(false);
  const fm = (id: string, defaultMessage: string, values?: Record<string, string | number>) =>
    localize(formatMessage, id, defaultMessage, values);

  const updatePolicy = (patch: Partial<ComputerUseMessagesPolicy>) => {
    setWorkbenchPreferences({ computerUseMessagesPolicy: { ...policy, rules, ...patch } });
  };

  const selectedReadOption = READ_DEFAULT_OPTIONS.find((option) => option.value === policy.readDefault) ?? READ_DEFAULT_OPTIONS[0];
  const policyLabel = fm("settings.computerUse.messages.readAccess.policyLabel", "Reading behavior");
  const policyDescription = fm(selectedReadOption.policyId, selectedReadOption.policyDefault);
  const optionDescriptions = Object.fromEntries(READ_DEFAULT_OPTIONS.map((option) => [
    option.value, fm(option.descriptionId, option.descriptionDefault),
  ]));
  const ruleLabel = (value: MessagesPermissionRuleValue) => {
    const option = RULE_OPTIONS.find((entry) => entry.value === value) ?? RULE_OPTIONS[1];
    return fm(option.id, option.defaultMessage);
  };

  const removeRead = async (rule: ComputerUseMessagesRule) => {
    const confirmed = await showConfirm({
      title: fm("settings.computerUse.messages.readAccess.removeDialog.title", "Remove saved read permission for “{displayName}”?", { displayName: rule.contact }),
      message: rule.read === "allow"
        ? fm("settings.computerUse.messages.readAccess.removeDialog.allowSubtitle", "ChatGPT will be able to read this chat without asking")
        : fm("settings.computerUse.messages.readAccess.removeDialog.subtitle", "ChatGPT will ask before using messages from this chat"),
      confirmLabel: fm("settings.computerUse.messages.removePermissionDialog.confirm", "Remove"),
      cancelLabel: fm("settings.computerUse.messages.removePermissionDialog.cancel", "Cancel"),
      danger: true,
    });
    if (!confirmed) return;
    updatePolicy({
      rules: rules.flatMap((entry) => entry.id !== rule.id ? [entry] : (entry.send === "ask" ? [] : [{ ...entry, read: "ask" as const }])),
    });
  };

  const removeSend = async (rule: ComputerUseMessagesRule) => {
    const confirmed = await showConfirm({
      title: fm("settings.computerUse.messages.allowedChats.removeDialog.title", "Remove saved send permission for “{displayName}”?", { displayName: rule.contact }),
      message: fm("settings.computerUse.messages.allowedChats.removeDialog.subtitle", "ChatGPT will ask before sending messages to this chat"),
      confirmLabel: fm("settings.computerUse.messages.removePermissionDialog.confirm", "Remove"),
      cancelLabel: fm("settings.computerUse.messages.removePermissionDialog.cancel", "Cancel"),
      danger: true,
    });
    if (!confirmed) return;
    updatePolicy({
      rules: rules.flatMap((entry) => entry.id !== rule.id ? [entry] : (entry.read === "ask" ? [] : [{ ...entry, send: "ask" as const }])),
    });
  };

  const addRule = (contact: string, read: MessagesPermissionRuleValue) => {
    const existing = rules.find((entry) => entry.contact.toLowerCase() === contact.toLowerCase());
    const nextRules = existing
      ? rules.map((entry) => entry.id === existing.id ? { ...entry, read } : entry)
      : [...rules, { id: `messages-rule-${Date.now().toString(36)}-${rules.length}`, contact, read, send: "ask" as const }];
    setAdding(false);
    updatePolicy({ rules: nextRules });
  };

  return (
    <div className="settings-computer-use settings-computer-use-messages" data-testid="computer-use-messages-subpage">
      <div className="settings-computer-use-messages-header">
        <Button size="sm" data-testid="computer-use-subpage-back" onClick={onBack}>
          <ChevronLeft size={14} />{isEn ? "Back" : "返回"}
        </Button>
        <h3 className="settings-group-title" style={{ margin: 0 }}>
          {fm("settings.computerUse.messages.pluginTitle", "Messages")}
        </h3>
      </div>
      <p className="settings-note">{fm("settings.computerUse.messages.description", "Let ChatGPT read and send messages")}</p>

      <section className="settings-group" aria-labelledby="computer-use-messages-read-access">
        <h3 className="settings-group-title" id="computer-use-messages-read-access">
          {fm("settings.computerUse.messages.readAccess.title", "Read access")}
        </h3>
        <div className="settings-card">
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{policyLabel}</div>
              <div className="settings-row-description" data-testid="computer-use-messages-read-policy-description">{policyDescription}</div>
            </div>
            <div className="settings-row-control">
              <SelectMenu
                ariaLabel={policyLabel}
                className="settings-select settings-select-regular"
                align="end"
                menuWidth={280}
                value={policy.readDefault}
                disabled={!active}
                optionDescriptions={optionDescriptions}
                onValueChange={(value) => updatePolicy({ readDefault: value as MessagesDefaultPolicy })}
              >
                {READ_DEFAULT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {fm(option.labelId, option.labelDefault)}
                  </option>
                ))}
              </SelectMenu>
            </div>
          </div>
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{fm("settings.computerUse.messages.readAccess.savedPermissions", "Per-chat permissions")}</div>
            </div>
            <div className="settings-row-control">
              <button type="button" className="settings-action-button" data-testid="computer-use-messages-add" disabled={!active} onClick={() => setAdding(true)}>
                <Plus size={14} aria-hidden="true" />
                {fm("settings.computerUse.messages.readAccess.add", "Add")}
              </button>
            </div>
          </div>
          {rules.length === 0 ? (
            <div className="settings-row settings-computer-use-empty">
              <span className="settings-note">{fm("settings.computerUse.messages.readAccess.empty", "None yet")}</span>
            </div>
          ) : rules.map((rule) => (
            <div className="settings-row settings-computer-use-messages-rule" key={`read-${rule.id}`} data-messages-read-rule={rule.id}>
              <div className="settings-row-copy">
                <div className="settings-row-title">{rule.contact}</div>
                <div className="settings-row-description">{ruleLabel(rule.read)}</div>
              </div>
              <div className="settings-row-control">
                <button
                  type="button"
                  className="settings-action-button settings-computer-use-remove"
                  data-danger="true"
                  disabled={!active}
                  aria-label={fm("settings.computerUse.messages.readAccess.removeAriaLabel", "Remove read permission for {displayName}", { displayName: rule.contact })}
                  onClick={() => void removeRead(rule)}
                >
                  <span><Trash2 size={16} aria-hidden="true" /></span>
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="settings-group" aria-labelledby="computer-use-messages-send-access">
        <h3 className="settings-group-title" id="computer-use-messages-send-access">
          {fm("settings.computerUse.messages.sendAccess.title", "Send access")}
        </h3>
        <div className="settings-card">
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{fm("settings.computerUse.messages.sendAccess.allowAll", "Always allow sending to all chats")}</div>
              <div className="settings-row-description">
                {fm("settings.computerUse.messages.sendAccess.allowAllDescription", "When on, ChatGPT can send to any chat without asking you to approve the message or its recipients")}
              </div>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="settings-toggle"
                role="switch"
                aria-label={fm("settings.computerUse.messages.sendAccess.allowAll", "Always allow sending to all chats")}
                aria-checked={policy.sendDefault === "allow_all"}
                data-active={policy.sendDefault === "allow_all"}
                data-testid="computer-use-messages-send-allow-all"
                disabled={!active}
                onClick={() => updatePolicy({ sendDefault: policy.sendDefault === "allow_all" ? "ask" : "allow_all" })}
              >
                <span />
              </button>
            </div>
          </div>
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{fm("settings.computerUse.messages.allowedChats.savedApprovals", "Per-chat approvals")}</div>
            </div>
          </div>
          {sendRules.length === 0 ? (
            <div className="settings-row settings-computer-use-empty">
              <span className="settings-note">{fm("settings.computerUse.messages.allowedChats.empty", "None yet")}</span>
            </div>
          ) : sendRules.map((rule) => (
            <div className="settings-row settings-computer-use-messages-rule" key={`send-${rule.id}`} data-messages-send-rule={rule.id}>
              <div className="settings-row-copy">
                <div className="settings-row-title">{rule.contact}</div>
              </div>
              <div className="settings-row-control">
                <button
                  type="button"
                  className="settings-action-button settings-computer-use-remove"
                  data-danger="true"
                  disabled={!active}
                  aria-label={fm("settings.computerUse.messages.allowedChats.removeAriaLabel", "Remove {displayName}", { displayName: rule.contact })}
                  onClick={() => void removeSend(rule)}
                >
                  <span><Trash2 size={16} aria-hidden="true" /></span>
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {adding && <AddChatDialog onCancel={() => setAdding(false)} onAdd={addRule} />}
    </div>
  );
}
