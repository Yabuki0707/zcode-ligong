export const files = {
  "src/price.mjs": `export function formatCents(cents) {
  const num = Number(cents);
  const sign = num < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(num));
  const dollars = Math.floor(abs / 100);
  const remainder = String(abs % 100).padStart(2, "0");
  return \`\${sign}$\${dollars}.\${remainder}\`;
}
`,
};
