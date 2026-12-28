import { streamErrorChevronIcon } from "../lib/stream-error-icon";
import "./ProcessDisclosureChevron.css";

export function ProcessDisclosureChevron({ expanded, className = "" }: { expanded: boolean; className?: string }) {
  return (
    <svg
      width={14}
      height={14}
      viewBox={streamErrorChevronIcon.viewBox}
      fill="none"
      className={className ? `mc-process-disclosure ${className}` : "mc-process-disclosure"}
      data-expanded={expanded}
      aria-hidden="true"
      data-source-icon="Hc2f"
    >
      <path d={streamErrorChevronIcon.path} fill="currentColor" />
    </svg>
  );
}
