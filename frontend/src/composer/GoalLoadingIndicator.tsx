import { useLayoutEffect, useRef } from "react";
import { synchronizeVisibleSpin } from "../components/loading-animation";
import { GoalLoadingIcon } from "./goal-source-icons";

export function GoalLoadingIndicator() {
  const element = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => synchronizeVisibleSpin(element.current!), []);
  return <span ref={element} className="composer-goal-loading animate-spin" data-loading-indicator aria-hidden="true"><GoalLoadingIcon size={12} /></span>;
}
