import { useEffect } from "react";
import { openAutomations, type ThreadAutomationEditor } from "../lib/automations-navigation";
import { ThreadAutomationPanel } from "./ThreadAutomationPanel";
import "../styles/shared-controls.css";
import "./SettingsCenter.css";

export interface SchedulerTabProps {
  title?: string;
  description?: string;
  active?: boolean;
  editor?: ThreadAutomationEditor;
  onClose?: () => void;
}

/** Legacy Settings › Scheduled editor retired: Codex 26.1218 has no scheduler
 * settings page; scheduled tasks are edited in the Scheduled directory and
 * its task detail panel. Keep the slug as a navigation entry to that page. */
function SchedulerRedirect() {
  useEffect(() => {
    openAutomations();
  }, []);
  return null;
}

export const SchedulerTab = ({ editor, onClose, active = true }: SchedulerTabProps) => editor
  ? <ThreadAutomationPanel editor={editor} onClose={onClose} active={active} />
  : <SchedulerRedirect />;
