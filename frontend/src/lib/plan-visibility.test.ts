import { describe, expect, it } from "vitest";
import {
  hasVisiblePlanSteps,
  planStepProgressStatus,
} from "./plan-visibility";
import { proposedPlanParts } from "./proposed-plan";
import type { PlanState } from "../stores/types";

const plan = (statuses: PlanState["plan"][number]["status"][]): PlanState => ({
  threadId: "thread-1",
  turnId: "turn-1",
  plan: statuses.map((status, index) => ({
    step: `Step ${index + 1}`,
    status,
  })),
});

describe("plan lifecycle visibility", () => {
  it("surfaces a pending canonical plan without treating it as executing", () => {
    const pending = plan(["pending", "pending"]);
    const step = pending.plan[0];

    expect(hasVisiblePlanSteps(pending)).toBe(true);
    expect(planStepProgressStatus(step, true)).toBe("pending");
  });

  it("only treats in_progress steps as actively running", () => {
    const executing = plan(["in_progress", "pending"]);
    const step = executing.plan[0];

    expect(hasVisiblePlanSteps(executing)).toBe(true);
    expect(planStepProgressStatus(step, true)).toBe("running");
    expect(planStepProgressStatus(step, false)).toBe("pending");
  });

  it("surfaces completed plans without showing a running animation", () => {
    const completed = plan(["completed", "completed"]);
    const step = completed.plan[0];

    expect(hasVisiblePlanSteps(completed)).toBe(true);
    expect(planStepProgressStatus(step, true)).toBe("completed");
  });

  it("keeps blank MiniCode plan items as part of the canonical snapshot", () => {
    const blank: PlanState = {
      threadId: "thread-1",
      turnId: "turn-1",
      plan: [{ step: "", status: "pending" }],
    };

    expect(hasVisiblePlanSteps(blank)).toBe(true);
  });

  it("W7FE5-07: proposedPlanParts obeys CommonMark fence rules and trims leading/trailing delimiter whitespace", () => {
    // Inline triple-backtick code span on a line must not open a fence.
    const inlineTicks = "```inline```\n  <proposed_plan>  \nStep 1\n  </proposed_plan>  \nDone";
    expect(proposedPlanParts(inlineTicks)).toEqual({
      before: "```inline```\n",
      plan: "Step 1",
      after: "Done",
      complete: true,
    });

    // A fenced block with trailing info string (` ```ts `) inside a fence must NOT close the fence.
    const fencedSample = "````md\n```ts\n<proposed_plan>\nFake\n</proposed_plan>\n````\n<proposed_plan>\nReal\n</proposed_plan>";
    expect(proposedPlanParts(fencedSample)).toMatchObject({
      plan: "Real",
      complete: true,
    });
  });
});
