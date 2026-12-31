import { formatRecord } from "./formatter.mjs";
import { normalizeText } from "./utils.mjs";

export function parseInput(text) {
  const clean = normalizeText(text);
  const [key, value] = clean.split(":");
  return formatRecord({ key, value: value ?? "" });
}

export function stripKey(key) {
  return normalizeText(key).toLowerCase();
}
