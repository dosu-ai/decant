import type { ToolKind } from "./model.ts";
import { redactSecrets } from "./redact.ts";

export interface ClassifiedTool {
  kind: ToolKind;
  mcpServer: string | null;
  baseName: string;
}

export function classifyTool(name: string): ClassifiedTool {
  if (name.startsWith("mcp__")) {
    const rest = name.slice("mcp__".length);
    const sep = rest.indexOf("__");
    if (sep !== -1) {
      return { kind: "mcp", mcpServer: rest.slice(0, sep), baseName: rest.slice(sep + 2) };
    }
    return { kind: "mcp", mcpServer: null, baseName: rest };
  }
  return { kind: "builtin", mcpServer: null, baseName: name };
}

export function headScalars(s: string, max: number): string {
  if (s.length <= max) {
    return s;
  }
  let head = "";
  let taken = 0;
  for (const ch of s) {
    if (taken === max) {
      break;
    }
    head += ch;
    taken += 1;
  }
  return head;
}

export function preview(s: string, max: number): string {
  const safe = redactSecrets(s);
  const head = headScalars(safe, max);
  return head.length === safe.length ? safe : `${head}…`;
}

export function previewHeadTail(s: string, max: number): string {
  const safe = redactSecrets(s);
  if (safe.length <= max) {
    return safe;
  }
  let scalars = 0;
  for (const _ of safe) {
    scalars += 1;
  }
  if (scalars <= max) {
    return safe;
  }
  const tailLen = Math.floor((max * 2) / 5);
  const headLen = max - tailLen;
  const omitted = scalars - headLen - tailLen;
  let head = "";
  let taken = 0;
  for (const ch of safe) {
    if (taken === headLen) {
      break;
    }
    head += ch;
    taken += 1;
  }
  const tail = tailLen === 0 ? "" : [...safe.slice(-tailLen * 2)].slice(-tailLen).join("");
  return `${head}${ELISION_BEFORE_COUNT}${omitted}${ELISION_AFTER_COUNT}${tail}`;
}

const ELISION_BEFORE_COUNT = "\n[… ";
const ELISION_AFTER_COUNT = " chars omitted …]\n";
const PREVIEW_ELISION = new RegExp(
  `${regExpLiteral(ELISION_BEFORE_COUNT)}(\\d+)${regExpLiteral(ELISION_AFTER_COUNT)}`,
);

export function regExpLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function previewOmittedCount(value: string | null | undefined): number | null {
  if (value == null) {
    return null;
  }
  const match = PREVIEW_ELISION.exec(value);
  return match?.[1] == null ? null : Number(match[1]);
}
