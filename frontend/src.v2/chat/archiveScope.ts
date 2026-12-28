import { runtime } from "../desktop/runtime";
import { getWebSocket } from "../hooks/useWebSocket";

export function archiveScope() {
  const config = runtime();
  return JSON.stringify([getWebSocket()?.sessionId, config?.windowInstanceId, config?.remoteHost?.id, config?.remoteHost?.generation]);
}
