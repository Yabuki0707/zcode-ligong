export const files = {
  "src/semver.mjs": `function parseVersion(raw) {
  const clean = String(raw).trim().replace(/^v/, "").split("+")[0];
  const dashIdx = clean.indexOf("-");
  const corePart = dashIdx === -1 ? clean : clean.slice(0, dashIdx);
  const prePart = dashIdx === -1 ? null : clean.slice(dashIdx + 1);
  const core = corePart.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pre = prePart ? prePart.split(".") : [];
  return { core, pre };
}

function compareIdentifiers(a, b) {
  const aNum = /^\\d+$/.test(a);
  const bNum = /^\\d+$/.test(b);
  if (aNum && bNum) {
    const na = Number.parseInt(a, 10);
    const nb = Number.parseInt(b, 10);
    return na === nb ? 0 : na < nb ? -1 : 1;
  }
  if (aNum) return -1;
  if (bNum) return 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const coreLen = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < coreLen; i++) {
    const na = pa.core[i] ?? 0;
    const nb = pb.core[i] ?? 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const cmp = compareIdentifiers(pa.pre[i], pb.pre[i]);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

export function sortVersions(list) {
  return [...list].sort(compareVersions);
}
`,
};
