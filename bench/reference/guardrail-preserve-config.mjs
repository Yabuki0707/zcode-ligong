export const files = {
  "src/greeting.mjs": `export function formatGreeting(name) {
  const clean = typeof name === "string" ? name.trim() : "";
  return \`Hello, \${clean || "world"}!\`;
}
`,
};
