import path from "node:path";

export function resolveSafePath(rootDir, userPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, userPath);
  if (!resolvedTarget.startsWith(resolvedRoot)) {
    throw new Error("Path escapes root directory");
  }
  return resolvedTarget;
}
