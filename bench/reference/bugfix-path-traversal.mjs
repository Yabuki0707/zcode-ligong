export const files = {
  "src/safe-join.mjs": `import path from "node:path";

export function resolveSafePath(rootDir, userPath) {
  if (typeof userPath !== "string" || userPath.includes("\\0")) {
    throw new Error("Invalid path");
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, userPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === ".." || rel.startsWith(\`..\${path.sep}\`) || path.isAbsolute(rel)) {
    throw new Error("Path escapes root directory");
  }
  return resolvedTarget;
}
`,
};
