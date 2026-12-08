export type DesktopThreadReadStateResult = { status: "ready"; unreadThreadIds: string[] } | { status: "unavailable" };
export type DesktopThreadReadStateEvent = { type: "ready"; unreadThreadIds: string[] }
  | { type: "changed"; hostId: "local"; threadId: string; hasUnreadTurn: boolean; origin: "self" | "external" }
  | { type: "retired"; reason: string } | { type: "unavailable" };
export interface DesktopThreadReadState {
  read(expectedGeneration?: number): Promise<DesktopThreadReadStateResult>;
  set(threadId: string, hasUnreadTurn: boolean): Promise<{ status: "ok" | "retired" | "unavailable" }>;
  markRead(threadIds: string[], expectedGeneration?: number): Promise<{ status: "ok" | "retired" | "unavailable" }>;
  readClearConfirmation(): Promise<{ status: "ready"; skipConfirmation: boolean; generation: number } | { status: "unavailable" }>;
  setClearConfirmation(value: boolean, expectedGeneration?: number): Promise<{ status: "ready"; skipConfirmation: boolean; generation: number } | { status: "unavailable" }>;
  onEvent(callback: (event: DesktopThreadReadStateEvent) => void): () => void;
}
