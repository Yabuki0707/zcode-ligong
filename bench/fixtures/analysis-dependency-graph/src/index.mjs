import { parseInput } from "./parser.mjs";
import { normalizeText } from "./utils.mjs";

export function run(raw) {
  return parseInput(normalizeText(raw));
}
