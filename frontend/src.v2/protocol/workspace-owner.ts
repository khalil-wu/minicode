export { workspaceRequestPath } from "./workspace-request-path";

const searchEmptyReasons = new WeakMap<readonly object[], string>();

export function setWorkspaceSearchEmptyReason(results: readonly object[], reason?: string | null): void {
  if (typeof reason === "string" && reason) searchEmptyReasons.set(results, reason);
  else searchEmptyReasons.delete(results);
}

export function workspaceSearchEmptyReason(results: readonly object[]): string | undefined {
  return searchEmptyReasons.get(results);
}

export interface WorkspaceRequestOwner {
  session_id: string;
  conversation_id: string;
  environment_id?: string;
  path_uri?: string;
}

type WorkspaceRuntimeOwner = { session_id: string; conversation_id: string; workspace_root: string };
let readRuntimeOwner: () => WorkspaceRuntimeOwner | undefined = () => undefined;
export function bindWorkspaceOwnerRuntime(read: () => WorkspaceRuntimeOwner | undefined): void { readRuntimeOwner = read; }

export function workspaceRequestOwner(): WorkspaceRequestOwner | undefined {
  const owner = readRuntimeOwner();
  return owner?.session_id && owner.conversation_id ? { session_id: owner.session_id, conversation_id: owner.conversation_id } : undefined;
}

export function workspaceViewRoot(): string { return readRuntimeOwner()?.workspace_root ?? ""; }
export function workspaceSessionId(): string { return readRuntimeOwner()?.session_id ?? ""; }
export function workspaceHasConversation(): boolean { return Boolean(readRuntimeOwner()?.conversation_id); }

export function appendWorkspaceOwner(url: URL, owner = workspaceRequestOwner()): void {
  if (!owner) return;
  url.searchParams.set("session_id", readRuntimeOwner()?.session_id || owner.session_id);
  url.searchParams.set("conversation_id", owner.conversation_id);
  if (owner.environment_id) url.searchParams.set("environment_id", owner.environment_id);
}

export function workspaceFileOwner(file: { session_id?: string; conversation_id?: string; environment_id?: string; path_uri?: string }): WorkspaceRequestOwner | undefined {
  return file.session_id && file.conversation_id ? { session_id: file.session_id, conversation_id: file.conversation_id,
    environment_id: file.environment_id, path_uri: file.path_uri } : undefined;
}

function splitPathSegments(value: string): string[] {
  return value.replaceAll("\\", "/").split("/").filter((segment) => segment.length > 0 && segment !== ".");
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function encodeUriSegment(segment: string, isFirstWindowsDrive = false): string {
  if (isFirstWindowsDrive && /^[A-Za-z]:$/.test(segment)) return segment;
  return encodeURIComponent(segment);
}

function rebaseFilePathUri(
  oldPathUri: string,
  oldPath: string,
  newPath: string,
): string | undefined {
  try {
    const parsed = new URL(oldPathUri);
    if (parsed.protocol !== "file:" || parsed.search || parsed.hash) return undefined;
    const rawSegments = parsed.pathname.split("/").filter(Boolean);
    const oldSegments = splitPathSegments(oldPath);
    const newSegments = splitPathSegments(newPath);
    if (!oldSegments.length || !newSegments.length || rawSegments.length < oldSegments.length) {
      return undefined;
    }
    const windows = /^\/[A-Za-z]:(?:\/|$)/.test(parsed.pathname) || Boolean(parsed.host);
    const tailOffset = rawSegments.length - oldSegments.length;
    for (let index = 0; index < oldSegments.length; index += 1) {
      const actual = safeDecodeSegment(rawSegments[tailOffset + index]);
      const expected = oldSegments[index];
      const matches = windows
        ? actual.toLowerCase() === expected.toLowerCase()
        : actual === expected;
      if (!matches) return undefined;
    }
    const prefixSegments = rawSegments.slice(0, tailOffset);
    const encodedNew = newSegments.map((segment, index) =>
      encodeUriSegment(segment, prefixSegments.length === 0 && index === 0),
    );
    const pathname = `/${[...prefixSegments, ...encodedNew].join("/")}`;
    return `file://${parsed.host}${pathname}`;
  } catch {
    return undefined;
  }
}

export function renameWorkspaceOwner(
  owner: WorkspaceRequestOwner | undefined,
  oldRelativePath: string,
  newRelativePath: string,
  renamedSuffix = "",
  renamedTargetOwner?: WorkspaceRequestOwner,
): WorkspaceRequestOwner | undefined {
  if (!owner) return undefined;
  if (!owner.path_uri) return owner;

  if (renamedTargetOwner?.path_uri) {
    const sameConversation =
      !renamedTargetOwner.conversation_id
      || !owner.conversation_id
      || renamedTargetOwner.conversation_id === owner.conversation_id;
    const sameEnvironment =
      !renamedTargetOwner.environment_id
      || !owner.environment_id
      || renamedTargetOwner.environment_id === owner.environment_id;
    if (sameConversation && sameEnvironment) {
      const baseUri = renamedTargetOwner.path_uri.replace(/\/+$/, "");
      const suffixSegments = splitPathSegments(renamedSuffix);
      const nextUri = suffixSegments.length
        ? `${baseUri}/${suffixSegments.map((segment) => encodeUriSegment(segment)).join("/")}`
        : renamedTargetOwner.path_uri;
      return { ...owner, path_uri: nextUri };
    }
  }

  const rebasedUri = rebaseFilePathUri(owner.path_uri, oldRelativePath, newRelativePath);
  if (rebasedUri) {
    return { ...owner, path_uri: rebasedUri };
  }

  // Never keep a stale path_uri when rebasing fails; drop path_uri so requests
  // fall back to the renamed tab path while preserving conversation ownership.
  const { path_uri: _stalePathUri, ...withoutPathUri } = owner;
  return withoutPathUri;
}
