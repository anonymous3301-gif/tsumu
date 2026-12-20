// Runtime values and value helpers for Tsumu.

import type { Capabilities } from "./capabilities.ts";
import type { McpManager } from "./mcp.ts";
import type { Env } from "./env.ts";
import type { FnBody, Param } from "./ast.ts";
import type { ImportTraceEntry, LumiRuntimeError, ModuleInfo, Pos } from "./errors.ts";

export type LumiMap = Map<string, LumiValue>;

export type LumiValue =
  | null
  | boolean
  | number
  | string
  | LumiValue[]
  | LumiMap
  | LumiFunction
  | BuiltinFunction;

export interface ToolApprovalRequest {
  name: string;
  description: string | null;
  args: LumiValue[];
}

/** Host-side callback invoked when an agent wants to call a tool that is not auto-approved. */
export type ToolApprover = (request: ToolApprovalRequest) => boolean | Promise<boolean>;

export interface ToolAuthorization {
  allowed: boolean;
  reason: string;
}

/** Audit event emitted for every tool authorization decision. */
export interface ToolEvent {
  name: string;
  args: LumiValue[];
  allowed: boolean;
  reason: string;
}

export interface BuiltinContext {
  pos: Pos;
  call(fn: LumiValue, args: LumiValue[]): Promise<LumiValue>;
  error(message: string, hint?: string): LumiRuntimeError;
  output(text: string): void;
  caps: Capabilities;
  mcp: McpManager;
  /**
   * Authorize an external tool call (Tsumu tool function or MCP tool).
   * `name` is the canonical policy/audit name (MCP: "mcp:<server>/<tool>").
   */
  authorizeToolCall(
    name: string,
    description: string | null,
    args: LumiValue[],
    autoListed: boolean,
  ): Promise<ToolAuthorization>;
}

export type BuiltinImpl = (args: LumiValue[], ctx: BuiltinContext) => LumiValue | Promise<LumiValue>;

export class BuiltinFunction {
  name: string;
  impl: BuiltinImpl;

  constructor(name: string, impl: BuiltinImpl) {
    this.name = name;
    this.impl = impl;
  }
}

export class LumiFunction {
  name: string | null;
  params: Param[];
  body: FnBody;
  closure: Env;
  isTool: boolean;
  description: string | null;
  /** Module where the function was defined (for diagnostics when called from elsewhere). */
  moduleInfo: ModuleInfo | null;
  importTrace: ImportTraceEntry[];

  constructor(
    name: string | null,
    params: Param[],
    body: FnBody,
    closure: Env,
    isTool = false,
    description: string | null = null,
    moduleInfo: ModuleInfo | null = null,
    importTrace: ImportTraceEntry[] = [],
  ) {
    this.name = name;
    this.params = params;
    this.body = body;
    this.closure = closure;
    this.isTool = isTool;
    this.description = description;
    this.moduleInfo = moduleInfo;
    this.importTrace = importTrace;
  }
}

export function isMap(v: unknown): v is LumiMap {
  return v instanceof Map;
}

export function isCallable(v: LumiValue): v is LumiFunction | BuiltinFunction {
  return v instanceof LumiFunction || v instanceof BuiltinFunction;
}

export function typeName(v: LumiValue): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return "number";
  if (typeof v === "string") return "string";
  if (Array.isArray(v)) return "list";
  if (v instanceof Map) return "map";
  if (v instanceof LumiFunction || v instanceof BuiltinFunction) return "function";
  return "unknown";
}

/** Tsumu truthiness: only false and null are falsy. */
export function isTruthy(v: LumiValue): boolean {
  return v !== false && v !== null;
}

export function lumiEquals(a: LumiValue, b: LumiValue): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!lumiEquals(a[i], b[i])) return false;
    }
    return true;
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (!b.has(k)) return false;
      if (!lumiEquals(v, b.get(k)!)) return false;
    }
    return true;
  }
  return false;
}

function formatNumber(n: number): string {
  if (Object.is(n, -0)) return "0";
  return String(n);
}

const PLAIN_KEY = /^[\p{L}_][\p{L}\p{N}_]*$/u;

function formatValue(v: LumiValue, quoteStrings: boolean): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return formatNumber(v);
  if (typeof v === "string") return quoteStrings ? JSON.stringify(v) : v;
  if (Array.isArray(v)) return "[" + v.map((x) => formatValue(x, true)).join(", ") + "]";
  if (v instanceof Map) {
    const parts: string[] = [];
    for (const [k, val] of v) {
      const key = PLAIN_KEY.test(k) ? k : JSON.stringify(k);
      parts.push(`${key}: ${formatValue(val, true)}`);
    }
    return "{" + parts.join(", ") + "}";
  }
  if (v instanceof LumiFunction) {
    if (v.isTool) return `<tool ${v.name ?? "anonymous"}>`;
    return `<fn ${v.name ?? "anonymous"}>`;
  }
  if (v instanceof BuiltinFunction) return `<builtin ${v.name}>`;
  return "<unknown>";
}

/** Human-readable string used by print(), interpolation and str(). */
export function toDisplay(v: LumiValue): string {
  return formatValue(v, false);
}

/** Quoted / explicit representation used in diagnostics and the REPL. */
export function toRepr(v: LumiValue): string {
  return formatValue(v, true);
}

/** Convert a Tsumu value to a plain JS JSON-compatible value. Throws on functions. */
export function toPlainValue(v: LumiValue): unknown {
  if (v === null) return null;
  if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((x) => toPlainValue(x));
  if (v instanceof Map) {
    const obj: Record<string, unknown> = {};
    for (const [k, val] of v) obj[k] = toPlainValue(val);
    return obj;
  }
  throw new Error("functions cannot be converted to JSON");
}

/** Convert a value produced by JSON.parse into Tsumu values. */
export function fromPlainValue(x: unknown): LumiValue {
  if (x === null || x === undefined) return null;
  if (typeof x === "boolean" || typeof x === "number" || typeof x === "string") return x;
  if (Array.isArray(x)) return x.map((item) => fromPlainValue(item));
  if (typeof x === "object") {
    const m: LumiMap = new Map();
    for (const [k, val] of Object.entries(x as Record<string, unknown>)) {
      m.set(k, fromPlainValue(val));
    }
    return m;
  }
  return null;
}

/** Cheap Levenshtein distance for "did you mean" hints. */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let cur = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[n];
}

export function suggestName(target: string, candidates: Iterable<string>, maxDistance = 2): string | null {
  const lowerTarget = target.toLowerCase();
  let best: string | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    if (c === target) continue;
    const d = editDistance(lowerTarget, c.toLowerCase());
    if (d <= maxDistance && d < bestDist) {
      best = c;
      bestDist = d;
    }
  }
  return best;
}
