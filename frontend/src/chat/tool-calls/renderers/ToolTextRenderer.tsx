import { codeModeToolKind, type ToolCallRecord } from "../../../lib/tool-call-reducer";
import { safeJsonParse } from "../../../lib/safe-parse";
import { useI18n } from "../../../i18n";
import "./tool-text-renderer.css";

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export const isUserQuestionRecord = (record: ToolCallRecord): boolean =>
  record.name === "ask_user" || record.name === "request_user_input";

export function usesCodeTypography(record: ToolCallRecord): boolean {
  if (record.activityKind === "commandExecution" || record.activityKind === "fileRead") return true;
  if (["command", "code", "file"].includes(record.resultKind || "")) return true;
  if (codeModeToolKind(record) || ["run_command", "exec_command", "shell_command", "bash", "read_file"].includes(record.name)) return true;
  const args = asRecord(record.args);
  return ["evaluate", "get_dom", "get_html", "get_console_logs", "get_network_logs"].includes(String(args.action || ""));
}

const isStackTrace = (text: string): boolean =>
  /(?:^|\n)\s*(?:Traceback \(most recent call last\):|File ".+", line \d+|at .+\(.+:\d+(?::\d+)?\))/.test(text);

export function ToolResultText({ record, text, className = "", label, error = false }: {
  record: ToolCallRecord;
  text: string;
  className?: string;
  label?: string;
  error?: boolean;
}) {
  const monospace = usesCodeTypography(record) || (error && isStackTrace(text));
  const Tag = monospace ? "pre" : "div";
  return <Tag className={`${className} ${monospace ? "tool-result-code" : "tool-result-text"}`} aria-label={label} tabIndex={0}>{text}</Tag>;
}

type InputQuestion = { id: string; question: string };
type InputAnswerEntry = { answers?: unknown };
type InputAnswers = { answers?: Record<string, InputAnswerEntry> };

function formatStructuredAnswer(entry: InputAnswerEntry | undefined): string {
  if (!entry || typeof entry !== "object") return "";
  if (Array.isArray(entry.answers)) {
    return entry.answers.map((item) => String(item ?? "")).filter(Boolean).join(", ");
  }
  if (typeof entry.answers === "string") return entry.answers.trim();
  return "";
}

export function UserQuestionResult({ record, text }: { record: ToolCallRecord; text: string }) {
  const { t } = useI18n();
  const args = asRecord(record.args);
  const rawQuestions: InputQuestion[] = record.name === "ask_user"
    ? [{ id: "question", question: String(args.question || "") }]
    : (Array.isArray(args.questions)
      ? args.questions
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((item, index) => ({
          id: typeof item.id === "string" && item.id ? item.id : `q_${index}`,
          question: typeof item.question === "string" ? item.question : "",
        }))
      : []);
  const rawParsed = record.name === "request_user_input" ? safeJsonParse<unknown>(text, null) : null;
  const structured: InputAnswers = rawParsed && typeof rawParsed === "object" && !Array.isArray(rawParsed)
    ? rawParsed as InputAnswers
    : {};
  const structuredAnswers = structured.answers && typeof structured.answers === "object" && !Array.isArray(structured.answers)
    ? structured.answers
    : undefined;
  const canonicalResponse = record.name === "request_user_input" && structuredAnswers !== undefined;
  const questions: InputQuestion[] = rawQuestions.length > 0
    ? rawQuestions
    : (canonicalResponse
      ? Object.keys(structuredAnswers).map((id) => ({ id, question: "" }))
      : []);
  if (record.name === "request_user_input" && !canonicalResponse
    && ["failed", "blocked", "timeout"].includes(record.status)) {
    return <ToolResultText record={record} text={text} />;
  }
  if (questions.length === 0) {
    return <ToolResultText record={record} text={text} />;
  }
  const answer = text.startsWith("User answer:") ? text.slice("User answer:".length).trim() : "";
  const dismissed = text.startsWith("The user dismissed the question without answering.");
  const unanswered = dismissed || text.startsWith("The user did not answer the question.");
  return (
    <div className="tool-question-result">
      {questions.map((question) => {
        const response = formatStructuredAnswer(structuredAnswers?.[question.id]) || answer;
        return (
          <div key={question.id} className="tool-question-result-item">
            {question.question && <div className="tool-question-result-question">{question.question}</div>}
            {response ? <div className="tool-question-result-answer">{record.name !== "request_user_input" && <span>{t("你的回答")}</span>}<p>{response}</p></div>
              : canonicalResponse || record.name === "request_user_input" && record.status === "cancelled" ? <div className="tool-question-result-status">{t("未提供回答")}</div>
              : unanswered ? <div className="tool-question-result-status">{dismissed ? t("已关闭，未作答") : t("未作答")}</div>
                : record.status === "pending" || record.status === "running" ? <div className="tool-question-result-status">{t("等待你回复")}</div>
                  : <div className="tool-result-text">{text}</div>}
          </div>
        );
      })}
    </div>
  );
}
