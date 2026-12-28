import type { MiniCodeDesktop } from "../../src.v2/desktop/runtime";

// Suites for other desktop owners start with the host's default sidebar width.
export const sidebarWidthHost = {
  initializeSidebarWidth: () => ({ width: 340 }),
} satisfies Pick<MiniCodeDesktop["preferences"], "initializeSidebarWidth">;
