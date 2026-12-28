import { rankChangedFilePaths } from "./changes-file-matcher";

export interface ChangesFileEntry {
  path: string;
  additions?: number | null;
  deletions?: number | null;
  commentCount?: number;
}

type FileNode = { kind: "file"; key: string; name: string; entry: ChangesFileEntry };
type DirectoryNode = { kind: "directory"; key: string; name: string; children: TreeNode[] };
export type TreeNode = FileNode | DirectoryNode;

export function buildChangedFilesTree(entries: readonly ChangesFileEntry[], rankedPaths: readonly string[]): TreeNode[] {
  const root: DirectoryNode = { kind: "directory", key: "", name: "", children: [] };
  const directories = new Map<string, DirectoryNode>();
  const byPath = new Map(entries.map(entry => [entry.path, entry]));
  const rank = new Map(rankedPaths.map((path, index) => [path, index]));
  for (const path of rankedPaths) {
    const segments = path.replaceAll("\\", "/").split("/").filter(Boolean);
    let current = root;
    for (let index = 0; index < segments.length - 1; index++) {
      const key = segments.slice(0, index + 1).join("/") + "/";
      let directory = directories.get(key);
      if (!directory) {
        directory = { kind: "directory", key, name: segments[index], children: [] };
        directories.set(key, directory);
        current.children.push(directory);
      }
      current = directory;
    }
    current.children.push({ kind: "file", key: path, name: segments.at(-1)!, entry: byPath.get(path)! });
  }
  const flatten = (nodes: TreeNode[]): TreeNode[] => nodes.map(node => {
    if (node.kind === "file") return node;
    let merged = node;
    while (merged.children.length === 1 && merged.children[0].kind === "directory") {
      const child = merged.children[0];
      merged = { ...child, name: `${merged.name}/${child.name}` };
    }
    return { ...merged, children: flatten(merged.children) };
  }).sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
    return left.kind === "directory" ? left.name.localeCompare(right.name) : rank.get(left.key)! - rank.get(right.key)!;
  });
  return flatten(root.children);
}

/** The current review's priorities use the same directory order as its file tree. */
export function changedFilePathsInTreeOrder(entries: readonly ChangesFileEntry[]): string[] {
  const nodes = buildChangedFilesTree(entries, rankChangedFilePaths(entries.map(entry => entry.path), ""));
  const paths = (tree: readonly TreeNode[]): string[] => tree.flatMap(node => node.kind === "file" ? [node.key] : paths(node.children));
  return paths(nodes);
}
