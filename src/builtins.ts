// Standard library and built-in methods for Tsumu.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  BuiltinFunction,
  fromPlainValue,
  isCallable,
  isTruthy,
  lumiEquals,
  toDisplay,
  toPlainValue,
  toRepr,
  typeName,
} from "./values.ts";
import type { BuiltinContext, BuiltinImpl, LumiMap, LumiValue } from "./values.ts";
import type { Env } from "./env.ts";
import { createAiModule } from "./ai.ts";
import { createMcpModule } from "./mcp.ts";

// ------------------------------------------------------------------ helpers

function fn(name: string, impl: BuiltinImpl): BuiltinFunction {
  return new BuiltinFunction(name, impl);
}

function arity(
  name: string,
  args: LumiValue[],
  min: number,
  max: number,
  ctx: BuiltinContext,
): void {
  if (args.length < min || args.length > max) {
    const expected =
      min === max
        ? `${min} argument${min === 1 ? "" : "s"}`
        : `${min} to ${max} arguments`;
    throw ctx.error(`${name}() expects ${expected}, got ${args.length}.`);
  }
}

function needString(v: LumiValue, fnName: string, label: string, ctx: BuiltinContext): string {
  if (typeof v !== "string") {
    throw ctx.error(`${fnName}() expects ${label} to be a string, got ${typeName(v)}.`);
  }
  return v;
}

function needNumber(v: LumiValue, fnName: string, label: string, ctx: BuiltinContext): number {
  if (typeof v !== "number") {
    throw ctx.error(`${fnName}() expects ${label} to be a number, got ${typeName(v)}.`);
  }
  return v;
}

function needInt(v: LumiValue, fnName: string, label: string, ctx: BuiltinContext): number {
  if (typeof v !== "number" || !Number.isInteger(v)) {
    const shown = typeof v === "number" ? String(v) : typeName(v);
    throw ctx.error(`${fnName}() expects ${label} to be an integer, got ${shown}.`);
  }
  return v;
}

function needList(v: LumiValue, fnName: string, label: string, ctx: BuiltinContext): LumiValue[] {
  if (!Array.isArray(v)) {
    throw ctx.error(`${fnName}() expects ${label} to be a list, got ${typeName(v)}.`);
  }
  return v;
}

function needMap(v: LumiValue, fnName: string, label: string, ctx: BuiltinContext): LumiMap {
  if (!(v instanceof Map)) {
    throw ctx.error(`${fnName}() expects ${label} to be a map, got ${typeName(v)}.`);
  }
  return v;
}

function needCallable(v: LumiValue, fnName: string, label: string, ctx: BuiltinContext): LumiValue {
  if (!isCallable(v)) {
    throw ctx.error(`${fnName}() expects ${label} to be a function, got ${typeName(v)}.`);
  }
  return v;
}

function stringLength(s: string): number {
  return Array.from(s).length;
}

function normalizeSlice(start: number, end: number, len: number): [number, number] {
  let s = start < 0 ? Math.max(0, len + start) : Math.min(len, start);
  let e = end < 0 ? Math.max(0, len + end) : Math.min(len, end);
  if (e < s) e = s;
  return [s, e];
}

async function mergeSortAsync(
  arr: LumiValue[],
  compare: (a: LumiValue, b: LumiValue) => Promise<number>,
): Promise<LumiValue[]> {
  if (arr.length <= 1) return [...arr];
  const mid = Math.floor(arr.length / 2);
  const left = await mergeSortAsync(arr.slice(0, mid), compare);
  const right = await mergeSortAsync(arr.slice(mid), compare);
  const out: LumiValue[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if ((await compare(left[i], right[j])) <= 0) out.push(left[i++]);
    else out.push(right[j++]);
  }
  while (i < left.length) out.push(left[i++]);
  while (j < right.length) out.push(right[j++]);
  return out;
}

// ------------------------------------------------------------------- basics

const printFn = fn("print", (args, ctx) => {
  ctx.output(args.map((a) => toDisplay(a)).join(" ") + "\n");
  return null;
});

const strFn = fn("str", (args, ctx) => {
  arity("str", args, 1, 1, ctx);
  return toDisplay(args[0]);
});

const reprFn = fn("repr", (args, ctx) => {
  arity("repr", args, 1, 1, ctx);
  return toRepr(args[0]);
});

const numFn = fn("num", (args, ctx) => {
  arity("num", args, 1, 1, ctx);
  const v = args[0];
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string") {
    const t = v.trim();
    if (t === "") {
      throw ctx.error("num() cannot convert an empty string to a number.", 'Pass a numeric string like "42" or "3.14".');
    }
    const n = Number(t);
    if (Number.isNaN(n)) {
      throw ctx.error(`num() cannot parse ${JSON.stringify(v)} as a number.`);
    }
    if (!Number.isFinite(n)) {
      throw ctx.error(`num() result is not finite for ${JSON.stringify(v)}.`);
    }
    return n;
  }
  throw ctx.error(`num() expects a number, string, or bool, got ${typeName(v)}.`);
});

const intFn = fn("int", (args, ctx) => {
  arity("int", args, 1, 1, ctx);
  const v = args[0];
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw ctx.error("int() cannot convert a non-finite number.");
    return Math.trunc(v);
  }
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string") {
    const t = v.trim();
    if (t === "") throw ctx.error("int() cannot convert an empty string to a number.");
    const n = Number(t);
    if (Number.isNaN(n)) throw ctx.error(`int() cannot parse ${JSON.stringify(v)} as a number.`);
    if (!Number.isFinite(n)) throw ctx.error(`int() result is not finite for ${JSON.stringify(v)}.`);
    return Math.trunc(n);
  }
  throw ctx.error(`int() expects a number, string, or bool, got ${typeName(v)}.`);
});

const boolFn = fn("bool", (args, ctx) => {
  arity("bool", args, 1, 1, ctx);
  return isTruthy(args[0]);
});

const typeFn = fn("type", (args, ctx) => {
  arity("type", args, 1, 1, ctx);
  return typeName(args[0]);
});

function lengthOf(v: LumiValue, fnName: string, ctx: BuiltinContext): number {
  if (typeof v === "string") return stringLength(v);
  if (Array.isArray(v)) return v.length;
  if (v instanceof Map) return v.size;
  throw ctx.error(`${fnName}() expects a list, string, or map, got ${typeName(v)}.`);
}

const lenFn = fn("len", (args, ctx) => {
  arity("len", args, 1, 1, ctx);
  return lengthOf(args[0], "len", ctx);
});

const listFn = fn("list", (args, ctx) => {
  arity("list", args, 1, 1, ctx);
  const v = args[0];
  if (Array.isArray(v)) return [...v];
  if (typeof v === "string") return Array.from(v);
  if (v instanceof Map) {
    const out: LumiValue[] = [];
    for (const [k, val] of v) out.push([k, val]);
    return out;
  }
  throw ctx.error(`list() expects a list, string, or map, got ${typeName(v)}.`);
});

const rangeFn = fn("range", (args, ctx) => {
  arity("range", args, 1, 3, ctx);
  let start = 0;
  let stop = 0;
  let step = 1;
  if (args.length === 1) {
    stop = needInt(args[0], "range", "stop value", ctx);
  } else {
    start = needInt(args[0], "range", "start value", ctx);
    stop = needInt(args[1], "range", "stop value", ctx);
    if (args.length === 3) step = needInt(args[2], "range", "step", ctx);
  }
  if (step === 0) throw ctx.error("range() step cannot be 0.");
  let count: number;
  if (step > 0) count = stop > start ? Math.ceil((stop - start) / step) : 0;
  else count = start > stop ? Math.ceil((start - stop) / -step) : 0;
  if (count > 1_000_000) {
    throw ctx.error(`range() would create ${count} elements; the limit is 1,000,000.`);
  }
  const out: number[] = [];
  for (let k = 0; k < count; k++) out.push(start + k * step);
  return out;
});

const errorFn = fn("error", (args, ctx) => {
  arity("error", args, 1, 1, ctx);
  const msg = typeof args[0] === "string" ? args[0] : toDisplay(args[0]);
  throw ctx.error(msg);
});

const sleepFn = fn("sleep", async (args, ctx) => {
  arity("sleep", args, 1, 1, ctx);
  const ms = needNumber(args[0], "sleep", "argument", ctx);
  if (ms < 0) throw ctx.error("sleep() duration cannot be negative.");
  await new Promise((resolve) => setTimeout(resolve, ms));
  return null;
});

const envFn = fn("env", (args, ctx) => {
  arity("env", args, 1, 2, ctx);
  const name = needString(args[0], "env", "variable name", ctx);
  const denial = ctx.caps.checkEnv(name);
  if (denial) throw ctx.error(denial.message, denial.hint);
  const val = process.env[name];
  if (val === undefined) {
    if (args.length === 2) return args[1];
    throw ctx.error(`Environment variable '${name}' is not set.`, `Provide a default: env("${name}", "fallback")`);
  }
  return val;
});

// ------------------------------------------------------------------- lists

const pushFn = fn("push", (args, ctx) => {
  arity("push", args, 2, 2, ctx);
  const list = needList(args[0], "push", "first argument", ctx);
  list.push(args[1]);
  return list;
});

const popFn = fn("pop", (args, ctx) => {
  arity("pop", args, 1, 1, ctx);
  const list = needList(args[0], "pop", "argument", ctx);
  if (list.length === 0) throw ctx.error("pop() cannot remove from an empty list.");
  return list.pop()!;
});

const mapFn = fn("map", async (args, ctx) => {
  arity("map", args, 2, 2, ctx);
  const list = needList(args[0], "map", "first argument", ctx);
  const f = needCallable(args[1], "map", "second argument", ctx);
  const out: LumiValue[] = [];
  for (const item of list) out.push(await ctx.call(f, [item]));
  return out;
});

const filterFn = fn("filter", async (args, ctx) => {
  arity("filter", args, 2, 2, ctx);
  const list = needList(args[0], "filter", "first argument", ctx);
  const f = needCallable(args[1], "filter", "second argument", ctx);
  const out: LumiValue[] = [];
  for (const item of list) {
    if (isTruthy(await ctx.call(f, [item]))) out.push(item);
  }
  return out;
});

const reduceFn = fn("reduce", async (args, ctx) => {
  arity("reduce", args, 3, 3, ctx);
  const list = needList(args[0], "reduce", "first argument", ctx);
  let acc = args[1];
  const f = needCallable(args[2], "reduce", "third argument", ctx);
  for (const item of list) acc = await ctx.call(f, [acc, item]);
  return acc;
});

const sumFn = fn("sum", (args, ctx) => {
  arity("sum", args, 1, 1, ctx);
  const list = needList(args[0], "sum", "argument", ctx);
  let total = 0;
  for (let idx = 0; idx < list.length; idx++) {
    const v = list[idx];
    if (typeof v !== "number") {
      throw ctx.error(`sum() expects a list of numbers, but item ${idx} is ${typeName(v)}.`);
    }
    total += v;
  }
  return total;
});

const joinFn = fn("join", (args, ctx) => {
  arity("join", args, 1, 2, ctx);
  const list = needList(args[0], "join", "first argument", ctx);
  let sep = "";
  if (args.length === 2 && args[1] !== null) {
    sep = needString(args[1], "join", "separator", ctx);
  }
  return list.map((x) => toDisplay(x)).join(sep);
});

const sortFn = fn("sort", async (args, ctx) => {
  arity("sort", args, 1, 2, ctx);
  const list = needList(args[0], "sort", "first argument", ctx);
  let compare: (a: LumiValue, b: LumiValue) => Promise<number>;
  if (args.length === 2 && args[1] !== null) {
    const cmp = needCallable(args[1], "sort", "comparator", ctx);
    compare = async (a, b) => {
      const r = await ctx.call(cmp, [a, b]);
      if (typeof r !== "number") {
        throw ctx.error(`sort() comparator must return a number, got ${typeName(r)}.`);
      }
      return r;
    };
  } else {
    if (list.length === 0) return [];
    if (list.every((v) => typeof v === "number")) {
      compare = async (a, b) => (a as number) - (b as number);
    } else if (list.every((v) => typeof v === "string")) {
      compare = async (a, b) => {
        const sa = a as string;
        const sb = b as string;
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      };
    } else {
      throw ctx.error(
        "sort() needs all items to be numbers or all strings when no comparator is given.",
        "Pass a comparator instead, e.g. sort(list, fn(a, b) => a.age - b.age).",
      );
    }
  }
  return await mergeSortAsync(list, compare);
});

const reverseFn = fn("reverse", (args, ctx) => {
  arity("reverse", args, 1, 1, ctx);
  const list = needList(args[0], "reverse", "argument", ctx);
  return [...list].reverse();
});

const sliceFn = fn("slice", (args, ctx) => {
  arity("slice", args, 1, 3, ctx);
  const x = args[0];
  const start = args.length >= 2 && args[1] !== null ? needInt(args[1], "slice", "start index", ctx) : 0;
  let end: number;
  if (args.length >= 3 && args[2] !== null) {
    end = needInt(args[2], "slice", "end index", ctx);
  } else {
    end = typeof x === "string" ? stringLength(x) : Array.isArray(x) ? x.length : 0;
  }
  if (Array.isArray(x)) {
    const [s, e] = normalizeSlice(start, end, x.length);
    return x.slice(s, e);
  }
  if (typeof x === "string") {
    const chars = Array.from(x);
    const [s, e] = normalizeSlice(start, end, chars.length);
    return chars.slice(s, e).join("");
  }
  throw ctx.error(`slice() expects a list or string, got ${typeName(x)}.`);
});

const containsFn = fn("contains", (args, ctx) => {
  arity("contains", args, 2, 2, ctx);
  const container = args[0];
  const item = args[1];
  if (typeof container === "string") {
    if (typeof item !== "string") {
      throw ctx.error(`contains() expects a string to search for in a string, got ${typeName(item)}.`);
    }
    return container.includes(item);
  }
  if (Array.isArray(container)) {
    return container.some((x) => lumiEquals(x, item));
  }
  if (container instanceof Map) {
    return typeof item === "string" && container.has(item);
  }
  throw ctx.error(`contains() expects a string, list, or map as the first argument, got ${typeName(container)}.`);
});

const indexOfFn = fn("index_of", (args, ctx) => {
  arity("index_of", args, 2, 2, ctx);
  const container = args[0];
  const item = args[1];
  if (typeof container === "string") {
    if (typeof item !== "string") {
      throw ctx.error(`index_of() expects a string to search for in a string, got ${typeName(item)}.`);
    }
    const idx = container.indexOf(item);
    if (idx < 0) return -1;
    return stringLength(container.slice(0, idx));
  }
  if (Array.isArray(container)) {
    return container.findIndex((x) => lumiEquals(x, item));
  }
  throw ctx.error(`index_of() expects a string or list as the first argument, got ${typeName(container)}.`);
});

// ----------------------------------------------------------------- strings

const splitFn = fn("split", (args, ctx) => {
  arity("split", args, 1, 2, ctx);
  const s = needString(args[0], "split", "first argument", ctx);
  if (args.length < 2 || args[1] === null) {
    const t = s.trim();
    return t === "" ? [] : t.split(/\s+/);
  }
  const sep = needString(args[1], "split", "separator", ctx);
  if (sep === "") return Array.from(s);
  return s.split(sep);
});

const trimFn = fn("trim", (args, ctx) => {
  arity("trim", args, 1, 1, ctx);
  return needString(args[0], "trim", "argument", ctx).trim();
});

const upperFn = fn("upper", (args, ctx) => {
  arity("upper", args, 1, 1, ctx);
  return needString(args[0], "upper", "argument", ctx).toUpperCase();
});

const lowerFn = fn("lower", (args, ctx) => {
  arity("lower", args, 1, 1, ctx);
  return needString(args[0], "lower", "argument", ctx).toLowerCase();
});

const startsWithFn = fn("starts_with", (args, ctx) => {
  arity("starts_with", args, 2, 2, ctx);
  const s = needString(args[0], "starts_with", "first argument", ctx);
  const prefix = needString(args[1], "starts_with", "second argument", ctx);
  return s.startsWith(prefix);
});

const endsWithFn = fn("ends_with", (args, ctx) => {
  arity("ends_with", args, 2, 2, ctx);
  const s = needString(args[0], "ends_with", "first argument", ctx);
  const suffix = needString(args[1], "ends_with", "second argument", ctx);
  return s.endsWith(suffix);
});

const replaceFn = fn("replace", (args, ctx) => {
  arity("replace", args, 3, 3, ctx);
  const s = needString(args[0], "replace", "first argument", ctx);
  const from = needString(args[1], "replace", "second argument", ctx);
  const to = needString(args[2], "replace", "third argument", ctx);
  if (from === "") throw ctx.error("replace() search string cannot be empty.");
  return s.split(from).join(to);
});

const repeatFn = fn("repeat", (args, ctx) => {
  arity("repeat", args, 2, 2, ctx);
  const s = needString(args[0], "repeat", "first argument", ctx);
  const count = needInt(args[1], "repeat", "count", ctx);
  if (count < 0) throw ctx.error("repeat() count cannot be negative.");
  if (s.length * count > 1_000_000) {
    throw ctx.error(`repeat() result is too large (${s.length * count} characters; the limit is 1,000,000).`);
  }
  return s.repeat(count);
});

const charsFn = fn("chars", (args, ctx) => {
  arity("chars", args, 1, 1, ctx);
  return Array.from(needString(args[0], "chars", "argument", ctx));
});

const linesFn = fn("lines", (args, ctx) => {
  arity("lines", args, 1, 1, ctx);
  return needString(args[0], "lines", "argument", ctx).split(/\r\n|\r|\n/);
});

// -------------------------------------------------------------------- maps

const keysFn = fn("keys", (args, ctx) => {
  arity("keys", args, 1, 1, ctx);
  const m = needMap(args[0], "keys", "argument", ctx);
  return [...m.keys()];
});

const valuesFn = fn("values", (args, ctx) => {
  arity("values", args, 1, 1, ctx);
  const m = needMap(args[0], "values", "argument", ctx);
  return [...m.values()];
});

const entriesFn = fn("entries", (args, ctx) => {
  arity("entries", args, 1, 1, ctx);
  const m = needMap(args[0], "entries", "argument", ctx);
  const out: LumiValue[] = [];
  for (const [k, v] of m) out.push([k, v]);
  return out;
});

const getFn = fn("get", (args, ctx) => {
  arity("get", args, 2, 3, ctx);
  const m = needMap(args[0], "get", "first argument", ctx);
  const key = needString(args[1], "get", "key", ctx);
  if (m.has(key)) return m.get(key)!;
  return args.length >= 3 ? args[2] : null;
});

const hasFn = fn("has", (args, ctx) => {
  arity("has", args, 2, 2, ctx);
  const m = needMap(args[0], "has", "first argument", ctx);
  const key = needString(args[1], "has", "key", ctx);
  return m.has(key);
});

const mergeFn = fn("merge", (args, ctx) => {
  arity("merge", args, 2, 2, ctx);
  const a = needMap(args[0], "merge", "first argument", ctx);
  const b = needMap(args[1], "merge", "second argument", ctx);
  const out: LumiMap = new Map(a);
  for (const [k, v] of b) out.set(k, v);
  return out;
});

// -------------------------------------------------------------------- JSON

const jsonParseFn = fn("json.parse", (args, ctx) => {
  arity("json.parse", args, 1, 1, ctx);
  const text = needString(args[0], "json.parse", "argument", ctx);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw ctx.error(
      `json.parse() failed: ${e instanceof Error ? e.message : String(e)}`,
      "Make sure the string is valid JSON.",
    );
  }
  return fromPlainValue(data);
});

const jsonStringifyFn = fn("json.stringify", (args, ctx) => {
  arity("json.stringify", args, 1, 2, ctx);
  let indent = 0;
  if (args.length === 2 && args[1] !== null) {
    indent = needInt(args[1], "json.stringify", "indent", ctx);
    if (indent < 0 || indent > 10) {
      throw ctx.error("json.stringify() indent must be between 0 and 10.");
    }
  }
  let plain: unknown;
  try {
    plain = toPlainValue(args[0]);
  } catch (e) {
    throw ctx.error(`json.stringify() failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return JSON.stringify(plain, null, indent > 0 ? indent : undefined);
});

// -------------------------------------------------------------------- math

function mathUnaryImpl(displayName: string, op: (x: number) => number): BuiltinImpl {
  return (args, ctx) => {
    arity(displayName, args, 1, 1, ctx);
    const x = needNumber(args[0], displayName, "argument", ctx);
    const result = op(x);
    if (Number.isNaN(result)) throw ctx.error(`${displayName}() is undefined for input ${x}.`);
    if (!Number.isFinite(result)) throw ctx.error(`${displayName}() result is not finite for input ${x}.`);
    return result;
  };
}

function mathPowImpl(displayName: string): BuiltinImpl {
  return (args, ctx) => {
    arity(displayName, args, 2, 2, ctx);
    const base = needNumber(args[0], displayName, "base", ctx);
    const exponent = needNumber(args[1], displayName, "exponent", ctx);
    const result = Math.pow(base, exponent);
    if (Number.isNaN(result)) throw ctx.error(`${displayName}() is undefined for ${base} ** ${exponent}.`);
    if (!Number.isFinite(result)) throw ctx.error(`${displayName}() result is not finite for ${base} ** ${exponent}.`);
    return result;
  };
}

function mathMinMaxImpl(displayName: string, mode: "min" | "max"): BuiltinImpl {
  return (args, ctx) => {
    if (args.length === 0) throw ctx.error(`${displayName}() expects at least 1 argument.`);
    let items: LumiValue[];
    let label = (i: number) => `argument ${i + 1}`;
    if (args.length === 1 && Array.isArray(args[0])) {
      items = args[0];
      label = (i) => `item ${i}`;
    } else {
      items = args;
    }
    if (items.length === 0) throw ctx.error(`${displayName}() got an empty list.`);
    const nums = items.map((v, i) => needNumber(v, displayName, label(i), ctx));
    return mode === "min" ? Math.min(...nums) : Math.max(...nums);
  };
}

const randomFn = fn("math.random", (args, ctx) => {
  arity("math.random", args, 0, 0, ctx);
  return Math.random();
});

function buildMathModule(): LumiMap {
  const m: LumiMap = new Map();
  const unary: [string, (x: number) => number][] = [
    ["abs", Math.abs],
    ["floor", Math.floor],
    ["ceil", Math.ceil],
    ["round", Math.round],
    ["trunc", Math.trunc],
    ["sqrt", Math.sqrt],
    ["log", Math.log],
    ["log10", Math.log10],
    ["log2", Math.log2],
    ["exp", Math.exp],
    ["sin", Math.sin],
    ["cos", Math.cos],
    ["tan", Math.tan],
  ];
  for (const [name, op] of unary) {
    m.set(name, fn(`math.${name}`, mathUnaryImpl(`math.${name}`, op)));
  }
  m.set("pow", fn("math.pow", mathPowImpl("math.pow")));
  m.set("min", fn("math.min", mathMinMaxImpl("math.min", "min")));
  m.set("max", fn("math.max", mathMinMaxImpl("math.max", "max")));
  m.set("random", randomFn);
  m.set("pi", Math.PI);
  m.set("e", Math.E);
  return m;
}

// -------------------------------------------------------------------- HTTP

function readHeaders(v: LumiValue | undefined, name: string, ctx: BuiltinContext): Record<string, string> {
  if (v === undefined || v === null) return {};
  const m = needMap(v, name, "headers", ctx);
  const out: Record<string, string> = {};
  for (const [k, val] of m) {
    if (typeof val !== "string") {
      throw ctx.error(`${name}() header '${k}' must be a string, got ${typeName(val)}.`);
    }
    out[k] = val;
  }
  return out;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function deleteHeaderCaseInsensitive(headers: Record<string, string>, key: string): void {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === key.toLowerCase()) delete headers[k];
  }
}

async function httpCall(
  method: string,
  url: string,
  headers: Record<string, string>,
  body: string | undefined,
  ctx: BuiltinContext,
  name: string,
): Promise<string> {
  let currentUrl = url;
  let currentMethod = method;
  let currentBody = body;
  const currentHeaders: Record<string, string> = { ...headers };
  const maxRedirects = 5;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    // Capability check on every hop, so a redirect cannot reach a disallowed host.
    const denial = ctx.caps.checkNet(currentUrl);
    if (denial) throw ctx.error(denial.message, denial.hint);

    let res;
    try {
      res = await fetch(currentUrl, {
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw ctx.error(
        `${name}() could not reach ${currentUrl} (${msg}).`,
        "Check the URL and your network connection.",
      );
    }

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location");
      if (!location) {
        throw ctx.error(`${name}() received HTTP ${res.status} without a Location header from ${currentUrl}.`);
      }
      if (hop === maxRedirects) {
        throw ctx.error(`${name}() exceeded the redirect limit (${maxRedirects}) starting from ${url}.`);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw ctx.error(`${name}() received an invalid redirect target '${location}'.`);
      }
      // Never forward credentials across origins on redirect.
      if (nextUrl.origin !== new URL(currentUrl).origin) {
        deleteHeaderCaseInsensitive(currentHeaders, "authorization");
        deleteHeaderCaseInsensitive(currentHeaders, "cookie");
        deleteHeaderCaseInsensitive(currentHeaders, "proxy-authorization");
      }
      if (
        res.status === 303 ||
        ((res.status === 301 || res.status === 302) && currentMethod !== "GET" && currentMethod !== "HEAD")
      ) {
        currentMethod = "GET";
        currentBody = undefined;
        deleteHeaderCaseInsensitive(currentHeaders, "content-type");
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    const text = await res.text();
    if (!res.ok) {
      const snippet = text.length > 300 ? text.slice(0, 300) + "..." : text;
      throw ctx.error(
        `${name}() failed with HTTP ${res.status} ${res.statusText}: ${snippet || "(empty response body)"}`,
      );
    }
    return text;
  }
  throw ctx.error(`${name}() exceeded the redirect limit (${maxRedirects}) starting from ${url}.`);
}

const httpGetFn = fn("http.get", async (args, ctx) => {
  arity("http.get", args, 1, 2, ctx);
  const url = needString(args[0], "http.get", "url", ctx);
  const headers = readHeaders(args[1], "http.get", ctx);
  return await httpCall("GET", url, headers, undefined, ctx, "http.get");
});

const httpPostFn = fn("http.post", async (args, ctx) => {
  arity("http.post", args, 2, 3, ctx);
  const url = needString(args[0], "http.post", "url", ctx);
  const body = args[1];
  const headers = readHeaders(args[2], "http.post", ctx);
  let bodyText: string | undefined;
  if (typeof body === "string") {
    bodyText = body;
  } else if (body === null) {
    bodyText = undefined;
  } else if (Array.isArray(body) || body instanceof Map) {
    bodyText = JSON.stringify(toPlainValue(body));
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
    if (!hasContentType) headers["content-type"] = "application/json";
  } else {
    throw ctx.error(`http.post() body must be a string, list, map, or null, got ${typeName(body)}.`, "Maps and lists are sent as JSON.");
  }
  return await httpCall("POST", url, headers, bodyText, ctx, "http.post");
});

// -------------------------------------------------------------------- file

const fileReadFn = fn("file.read", (args, ctx) => {
  arity("file.read", args, 1, 1, ctx);
  const path = needString(args[0], "file.read", "path", ctx);
  const denial = ctx.caps.checkRead(path);
  if (denial) throw ctx.error(denial.message, denial.hint);
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    throw ctx.error(`file.read() could not read '${path}': ${e instanceof Error ? e.message : String(e)}`);
  }
});

const fileWriteFn = fn("file.write", (args, ctx) => {
  arity("file.write", args, 2, 2, ctx);
  const path = needString(args[0], "file.write", "path", ctx);
  const content = needString(args[1], "file.write", "content", ctx);
  const denial = ctx.caps.checkWrite(path);
  if (denial) throw ctx.error(denial.message, denial.hint);
  try {
    writeFileSync(path, content, "utf8");
  } catch (e) {
    throw ctx.error(`file.write() could not write '${path}': ${e instanceof Error ? e.message : String(e)}`);
  }
  return null;
});

const fileExistsFn = fn("file.exists", (args, ctx) => {
  arity("file.exists", args, 1, 1, ctx);
  const path = needString(args[0], "file.exists", "path", ctx);
  const denial = ctx.caps.checkRead(path);
  if (denial) throw ctx.error(denial.message, denial.hint);
  return existsSync(path);
});

// --------------------------------------------------------------- method maps

/** Bound methods share the same implementations as the global functions. */
export const listMethods: Map<string, BuiltinFunction> = new Map([
  ["map", mapFn],
  ["filter", filterFn],
  ["reduce", reduceFn],
  ["join", joinFn],
  ["push", pushFn],
  ["pop", popFn],
  ["slice", sliceFn],
  ["sort", sortFn],
  ["reverse", reverseFn],
  ["contains", containsFn],
  ["index_of", indexOfFn],
]);

export const stringMethods: Map<string, BuiltinFunction> = new Map([
  ["split", splitFn],
  ["trim", trimFn],
  ["upper", upperFn],
  ["lower", lowerFn],
  ["contains", containsFn],
  ["starts_with", startsWithFn],
  ["ends_with", endsWithFn],
  ["replace", replaceFn],
  ["slice", sliceFn],
  ["index_of", indexOfFn],
  ["repeat", repeatFn],
  ["chars", charsFn],
  ["lines", linesFn],
]);

export const mapMethods: Map<string, BuiltinFunction> = new Map([
  ["keys", keysFn],
  ["values", valuesFn],
  ["entries", entriesFn],
  ["get", getFn],
  ["has", hasFn],
  ["merge", mergeFn],
]);

export function bindMethod(receiver: LumiValue, target: BuiltinFunction): BuiltinFunction {
  return new BuiltinFunction(target.name, (args, ctx) => target.impl([receiver, ...args], ctx));
}

// ---------------------------------------------------------------- installation

export function installBuiltins(env: Env): void {
  // core
  env.define("print", printFn);
  env.define("str", strFn);
  env.define("repr", reprFn);
  env.define("num", numFn);
  env.define("int", intFn);
  env.define("bool", boolFn);
  env.define("type", typeFn);
  env.define("len", lenFn);
  env.define("list", listFn);
  env.define("range", rangeFn);
  env.define("error", errorFn);
  env.define("sleep", sleepFn);
  env.define("env", envFn);

  // collections & sequences (also usable in pipelines)
  env.define("map", mapFn);
  env.define("filter", filterFn);
  env.define("reduce", reduceFn);
  env.define("sum", sumFn);
  env.define("join", joinFn);
  env.define("sort", sortFn);
  env.define("reverse", reverseFn);
  env.define("push", pushFn);
  env.define("pop", popFn);
  env.define("slice", sliceFn);
  env.define("contains", containsFn);
  env.define("index_of", indexOfFn);
  env.define("keys", keysFn);
  env.define("values", valuesFn);
  env.define("entries", entriesFn);
  env.define("get", getFn);
  env.define("has", hasFn);
  env.define("merge", mergeFn);

  // strings
  env.define("split", splitFn);
  env.define("trim", trimFn);
  env.define("upper", upperFn);
  env.define("lower", lowerFn);
  env.define("starts_with", startsWithFn);
  env.define("ends_with", endsWithFn);
  env.define("replace", replaceFn);
  env.define("repeat", repeatFn);
  env.define("chars", charsFn);
  env.define("lines", linesFn);

  // modules
  const jsonModule: LumiMap = new Map();
  jsonModule.set("parse", jsonParseFn);
  jsonModule.set("stringify", jsonStringifyFn);
  env.define("json", jsonModule);

  env.define("math", buildMathModule());

  const httpModule: LumiMap = new Map();
  httpModule.set("get", httpGetFn);
  httpModule.set("post", httpPostFn);
  env.define("http", httpModule);

  const fileModule: LumiMap = new Map();
  fileModule.set("read", fileReadFn);
  fileModule.set("write", fileWriteFn);
  fileModule.set("exists", fileExistsFn);
  env.define("file", fileModule);

  // convenience math globals
  env.define("abs", fn("abs", mathUnaryImpl("abs", Math.abs)));
  env.define("floor", fn("floor", mathUnaryImpl("floor", Math.floor)));
  env.define("ceil", fn("ceil", mathUnaryImpl("ceil", Math.ceil)));
  env.define("round", fn("round", mathUnaryImpl("round", Math.round)));
  env.define("sqrt", fn("sqrt", mathUnaryImpl("sqrt", Math.sqrt)));
  env.define("min", fn("min", mathMinMaxImpl("min", "min")));
  env.define("max", fn("max", mathMinMaxImpl("max", "max")));
  env.define("pow", fn("pow", mathPowImpl("pow")));

  // AI
  const { ai, agent } = createAiModule();
  env.define("ai", ai);
  env.define("agent", agent);

  // MCP client (stdio, tools only)
  const { mcp } = createMcpModule();
  env.define("mcp", mcp);
}
