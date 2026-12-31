import { stripKey } from "./parser.mjs";

export function formatRecord(record) {
  return `${stripKey(record.key)}=${record.value}`;
}
