import artwork from "./goal-source-artwork.json";
import { createSourceIconFactory } from "../lib/source-icon";

const sourceIcon = createSourceIconFactory(artwork);

export const GoalTargetIcon = sourceIcon(["MA6w"]);
export const GoalClearIcon = sourceIcon(["HFnF"]);
export const GoalPauseIcon = sourceIcon(["ogMt"]);
export const GoalResumeIcon = sourceIcon(["LBtj"]);
export const GoalExpandIcon = sourceIcon(["u3Yk"]);
export const GoalLoadingIcon = sourceIcon(["JJW2"]);
export const GoalRevertIcon = sourceIcon(["IJRm"]);
