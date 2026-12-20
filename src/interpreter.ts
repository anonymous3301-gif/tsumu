// Tree-walking, async evaluator for Tsumu.

import * as fs from "node:fs";
import * as path from "node:path";
import { parseProgram } from "./parser.ts";
import { Env } from "./env.ts";
import { LumiRuntimeError, LumiSyntaxError } from "./errors.ts";
import type { Frame, ImportTraceEntry, ModuleInfo, Pos } from "./errors.ts";
import { Capabilities, canonicalizePath, isWithinPath } from "./capabilities.ts";
import type { CapabilityPolicy } from "./capabilities.ts";
import { McpManager } from "./mcp.ts";
import type { McpServerConfig } from "./mcp.ts";
import {
  BuiltinFunction,
  LumiFunction,
  isTruthy,
  lumiEquals,
  suggestName,
  toDisplay,
  typeName,
} from "./values.ts";
import type {
  BuiltinContext,
  LumiMap,
  LumiValue,
  ToolApprover,
  ToolAuthorization,
  ToolEvent,
} from "./values.ts";
import {
  bindMethod,
  installBuiltins,
  listMethods,
  mapMethods,
  stringMethods,
} from "./builtins.ts";
import type { AssignOp, Expr, Program, Stmt } from "./ast.ts";

class ReturnSignal {
  value: LumiValue;
  pos: Pos;
  constructor(value: LumiValue, pos: Pos) {
    this.value = value;
    this.pos = pos;
  }
}

class BreakSignal {
  pos: Pos;
  constructor(pos: Pos) {
    this.pos = pos;
  }
}

class ContinueSignal {
  pos: Pos;
  constructor(pos: Pos) {
    this.pos = pos;
  }
}

class UserThrow {
  value: LumiValue;
  pos: Pos;
  frames: Frame[];
  moduleInfo: ModuleInfo | null;
  importTrace: ImportTraceEntry[];
  constructor(
    value: LumiValue,
    pos: Pos,
    frames: Frame[],
    moduleInfo: ModuleInfo | null = null,
    importTrace: ImportTraceEntry[] = [],
  ) {
    this.value = value;
    this.pos = pos;
    this.frames = frames;
    this.moduleInfo = moduleInfo;
    this.importTrace = importTrace;
  }
}

type AssignExpr = Extract<Expr, { kind: "Assign" }>;
type ForStmt = Extract<Stmt, { kind: "For" }>;
type ImportStmt = Extract<Stmt, { kind: "Import" }>;

interface ModuleRecord {
  id: string;
  filename: string;
  env: Env;
  exports: Map<string, LumiValue>;
  state: "loading" | "loaded";
}

interface ModuleContext {
  id: string | null;
  filename: string;
  source: string;
  importTrace: ImportTraceEntry[];
  record: ModuleRecord | null;
}

export interface ToolPolicyOptions {
  /** true = approve all tools; string[] = approve these tool names. */
  approve?: boolean | string[];
  /** true = always ask for every tool; string[] = always ask for these names. Overrides approve/auto_tools. */
  forceAsk?: boolean | string[];
  /** true = deny all tools; string[] = deny these tool names. Takes precedence over everything. */
  deny?: boolean | string[];
  /** Host-side approver, called when a tool requires approval. If absent, the call is denied. */
  approver?: ToolApprover;
  /** Audit hook for every tool authorization decision. */
  onToolEvent?: (event: ToolEvent) => void;
}

export interface InterpreterOptions {
  output?: (text: string) => void;
  argv?: string[];
  /** Capability grants. Anything not granted is denied. */
  caps?: Partial<CapabilityPolicy>;
  /** Base directory for resolving relative paths in capability checks (default: process.cwd()). */
  cwd?: string;
  toolPolicy?: ToolPolicyOptions;
  /**
   * MCP servers the operator allows Tsumu to spawn on demand (from --mcp=config.json).
   * Scripts reference them by name via mcp.connect(); commands never come from scripts.
   */
  mcpServers?: Record<string, McpServerConfig>;
}

function stringLengthOf(s: string): number {
  return Array.from(s).length;
}

export class Interpreter {
  globals: Env;
  output: (text: string) => void;
  source: string;
  filename: string;
  frames: Frame[];
  caps: Capabilities;
  toolPolicy: ToolPolicyOptions;
  mcp: McpManager;
  cwd: string;
  /** Loaded modules keyed by canonical absolute path. */
  modules: Map<string, ModuleRecord>;
  /** Modules currently being evaluated (for cycle detection). */
  moduleStack: ModuleRecord[];
  /** Directory that imports are confined to unless --allow-read grants more. */
  moduleRoot: string;
  currentModule: ModuleContext;

  constructor(opts: InterpreterOptions = {}) {
    this.output =
      opts.output ??
      ((text: string) => {
        process.stdout.write(text);
      });
    this.source = "";
    this.filename = "<input>";
    this.frames = [];
    this.cwd = opts.cwd ?? process.cwd();
    this.caps = new Capabilities(opts.caps ?? {}, this.cwd);
    this.toolPolicy = opts.toolPolicy ?? {};
    this.mcp = new McpManager(opts.mcpServers ?? {});
    this.modules = new Map();
    this.moduleStack = [];
    this.moduleRoot = canonicalizePath(this.cwd, this.cwd);
    this.currentModule = {
      id: null,
      filename: "<input>",
      source: "",
      importTrace: [],
      record: null,
    };
    this.globals = new Env();
    installBuiltins(this.globals);
    const argv: LumiValue[] = [...(opts.argv ?? [])];
    this.globals.define("argv", argv);
  }

  /** Stop any MCP server processes started by this interpreter. Idempotent. */
  dispose(): void {
    this.mcp.dispose();
  }

  async run(source: string, filename = "<input>"): Promise<LumiValue> {
    this.frames = [];
    // Placeholders like <repl> / <eval> / <stdin> execute in the persistent globals scope.
    const placeholder = filename.startsWith("<");
    const program = parseProgram(source);
    this.source = source;
    this.filename = filename;

    let record: ModuleRecord | null = null;
    let entryEnv: Env = this.globals;
    let id: string | null = null;
    let display = filename;
    if (placeholder) {
      this.moduleRoot = canonicalizePath(this.cwd, this.cwd);
    } else {
      id = canonicalizePath(path.resolve(this.cwd, filename), this.cwd);
      display = this.displayPath(id);
      entryEnv = new Env(this.globals);
      record = { id, filename: display, env: entryEnv, exports: new Map(), state: "loading" };
      this.modules.set(id, record);
      this.moduleRoot = path.dirname(id);
    }

    const ctx: ModuleContext = { id, filename: display, source, importTrace: [], record };
    const prevCtx = this.currentModule;
    this.currentModule = ctx;
    if (record) this.moduleStack.push(record);
    try {
      const value = await this.execStmts(program.body, entryEnv);
      if (record) record.state = "loaded";
      return value;
    } catch (e) {
      if (e instanceof ReturnSignal) {
        throw this.error("'return' can only be used inside a function.", e.pos);
      }
      if (e instanceof BreakSignal) {
        throw this.error("'break' can only be used inside a loop.", e.pos);
      }
      if (e instanceof ContinueSignal) {
        throw this.error("'continue' can only be used inside a loop.", e.pos);
      }
      if (e instanceof UserThrow) {
        const err = new LumiRuntimeError(`Uncaught error: ${toDisplay(e.value)}`, e.pos, e.frames);
        err.moduleInfo = e.moduleInfo ?? { filename: ctx.filename, source: ctx.source };
        err.importTrace = e.importTrace;
        throw err;
      }
      throw e;
    } finally {
      this.currentModule = prevCtx;
      if (record) {
        const idx = this.moduleStack.lastIndexOf(record);
        if (idx >= 0) this.moduleStack.splice(idx, 1);
        if (record.state !== "loaded") this.modules.delete(record.id);
      }
    }
  }

  /** Display filename relative to cwd when inside it (forward slashes), otherwise absolute. */
  displayPath(absId: string): string {
    const rel = path.relative(this.cwd, absId);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
    return absId.split(path.sep).join("/");
  }

  error(message: string, pos: Pos, hint: string | null = null): LumiRuntimeError {
    const err = new LumiRuntimeError(message, pos, this.frames.slice(), hint);
    err.moduleInfo = { filename: this.currentModule.filename, source: this.currentModule.source };
    err.importTrace = this.currentModule.importTrace;
    return err;
  }

  // ------------------------------------------------------------- statements

  async execStmts(stmts: Stmt[], env: Env): Promise<LumiValue> {
    let last: LumiValue = null;
    for (const stmt of stmts) {
      last = await this.execStmt(stmt, env);
    }
    return last;
  }

  async execStmt(stmt: Stmt, env: Env): Promise<LumiValue> {
    switch (stmt.kind) {
      case "Import":
        return await this.execImport(stmt, env);
      case "Export": {
        await this.execStmt(stmt.decl, env);
        if (stmt.decl.kind === "Let" || stmt.decl.kind === "FnDecl") {
          const record = this.currentModule.record;
          if (record) record.exports.set(stmt.decl.name, env.lookup(stmt.decl.name)!);
        }
        return null;
      }
      case "Let": {
        const value = await this.evalExpr(stmt.init, env);
        if (value instanceof LumiFunction && value.name === null) value.name = stmt.name;
        env.define(stmt.name, value);
        return null;
      }
      case "FnDecl": {
        const f = new LumiFunction(
          stmt.name,
          stmt.params,
          stmt.body,
          env,
          stmt.isTool,
          stmt.description,
          { filename: this.currentModule.filename, source: this.currentModule.source },
          this.currentModule.importTrace,
        );
        env.define(stmt.name, f);
        return null;
      }
      case "Return": {
        const value = stmt.value ? await this.evalExpr(stmt.value, env) : null;
        throw new ReturnSignal(value, stmt.pos);
      }
      case "If": {
        for (const br of stmt.branches) {
          if (isTruthy(await this.evalExpr(br.cond, env))) {
            return await this.execStmts(br.body.stmts, new Env(env));
          }
        }
        if (stmt.elseBody) {
          return await this.execStmts(stmt.elseBody.stmts, new Env(env));
        }
        return null;
      }
      case "While": {
        while (isTruthy(await this.evalExpr(stmt.cond, env))) {
          try {
            await this.execStmts(stmt.body.stmts, new Env(env));
          } catch (e) {
            if (e instanceof BreakSignal) break;
            if (e instanceof ContinueSignal) continue;
            throw e;
          }
        }
        return null;
      }
      case "For":
        return await this.execFor(stmt, env);
      case "Try": {
        try {
          return await this.execStmts(stmt.body.stmts, new Env(env));
        } catch (e) {
          if (e instanceof LumiRuntimeError) {
            const catchEnv = new Env(env);
            if (stmt.catchVar) catchEnv.define(stmt.catchVar, this.errorValue(e));
            return await this.execStmts(stmt.handler.stmts, catchEnv);
          }
          if (e instanceof UserThrow) {
            const catchEnv = new Env(env);
            if (stmt.catchVar) catchEnv.define(stmt.catchVar, e.value);
            return await this.execStmts(stmt.handler.stmts, catchEnv);
          }
          throw e;
        }
      }
      case "Throw": {
        const value = await this.evalExpr(stmt.value, env);
        throw new UserThrow(
          value,
          stmt.pos,
          this.frames.slice(),
          { filename: this.currentModule.filename, source: this.currentModule.source },
          this.currentModule.importTrace,
        );
      }
      case "Break":
        throw new BreakSignal(stmt.pos);
      case "Continue":
        throw new ContinueSignal(stmt.pos);
      case "ExprStmt":
        return await this.evalExpr(stmt.expr, env);
    }
  }

  errorValue(e: LumiRuntimeError): LumiMap {
    const m: LumiMap = new Map();
    m.set("name", "RuntimeError");
    m.set("message", e.message);
    return m;
  }

  async execFor(stmt: ForStmt, env: Env): Promise<LumiValue> {
    const iterable = await this.evalExpr(stmt.iterable, env);
    let pairs: [LumiValue, LumiValue][] = [];
    let singleIndex: 0 | 1;
    if (Array.isArray(iterable)) {
      for (let idx = 0; idx < iterable.length; idx++) pairs.push([idx, iterable[idx]]);
      singleIndex = 1;
    } else if (typeof iterable === "string") {
      const chars = Array.from(iterable);
      for (let idx = 0; idx < chars.length; idx++) pairs.push([idx, chars[idx]]);
      singleIndex = 1;
    } else if (iterable instanceof Map) {
      for (const [k, v] of iterable) pairs.push([k, v]);
      singleIndex = 0;
    } else {
      throw this.error(
        `Cannot iterate over a ${typeName(iterable)} value.`,
        stmt.iterable.pos,
        "for loops work on lists, strings, and maps.",
      );
    }

    for (const pair of pairs) {
      const iterEnv = new Env(env);
      if (stmt.names.length === 1) {
        iterEnv.define(stmt.names[0], singleIndex === 1 ? pair[1] : pair[0]);
      } else {
        iterEnv.define(stmt.names[0], pair[0]);
        iterEnv.define(stmt.names[1], pair[1]);
      }
      try {
        await this.execStmts(stmt.body.stmts, new Env(iterEnv));
      } catch (e) {
        if (e instanceof BreakSignal) break;
        if (e instanceof ContinueSignal) continue;
        throw e;
      }
    }
    return null;
  }

  // ------------------------------------------------------------ expressions

  async evalExpr(expr: Expr, env: Env): Promise<LumiValue> {
    switch (expr.kind) {
      case "Literal":
        return expr.value;
      case "Interp": {
        let out = "";
        for (const part of expr.parts) {
          if (typeof part === "string") out += part;
          else out += toDisplay(await this.evalExpr(part, env));
        }
        return out;
      }
      case "Ident": {
        const value = env.lookup(expr.name);
        if (value === undefined) {
          const guess = suggestName(expr.name, env.names());
          throw this.error(
            `Undefined variable '${expr.name}'.`,
            expr.pos,
            guess ? `Did you mean '${guess}'?` : "Declare it first with 'let'.",
          );
        }
        return value;
      }
      case "List": {
        const out: LumiValue[] = [];
        for (const item of expr.items) out.push(await this.evalExpr(item, env));
        return out;
      }
      case "Map": {
        const m: LumiMap = new Map();
        for (const entry of expr.entries) {
          m.set(entry.key, await this.evalExpr(entry.value, env));
        }
        return m;
      }
      case "Fn": {
        const modInfo: ModuleInfo = {
          filename: this.currentModule.filename,
          source: this.currentModule.source,
        };
        const trace = this.currentModule.importTrace;
        if (expr.name) {
          const closure = new Env(env);
          const f = new LumiFunction(expr.name, expr.params, expr.body, closure, false, null, modInfo, trace);
          closure.define(expr.name, f);
          return f;
        }
        return new LumiFunction(null, expr.params, expr.body, env, false, null, modInfo, trace);
      }
      case "Unary": {
        const v = await this.evalExpr(expr.argument, env);
        if (expr.op === "not") return !isTruthy(v);
        if (typeof v !== "number") {
          throw this.error(`Unary '${expr.op}' requires a number, got ${typeName(v)}.`, expr.pos);
        }
        return expr.op === "-" ? -v : v;
      }
      case "Logical": {
        const left = await this.evalExpr(expr.left, env);
        if (expr.op === "and") {
          return isTruthy(left) ? await this.evalExpr(expr.right, env) : left;
        }
        if (expr.op === "or") {
          return isTruthy(left) ? left : await this.evalExpr(expr.right, env);
        }
        return left !== null ? left : await this.evalExpr(expr.right, env);
      }
      case "Binary": {
        const left = await this.evalExpr(expr.left, env);
        const right = await this.evalExpr(expr.right, env);
        return this.applyBinary(expr.op, left, right, expr.pos);
      }
      case "Assign":
        return await this.evalAssign(expr, env);
      case "Call": {
        const callee = await this.evalExpr(expr.callee, env);
        const args: LumiValue[] = [];
        for (const a of expr.args) args.push(await this.evalExpr(a, env));
        return await this.callValue(callee, args, expr.pos);
      }
      case "Index": {
        const obj = await this.evalExpr(expr.object, env);
        const idx = await this.evalExpr(expr.index, env);
        return this.getIndex(obj, idx, expr.pos);
      }
      case "Member": {
        const obj = await this.evalExpr(expr.object, env);
        return this.getMember(obj, expr.name, expr.pos);
      }
    }
  }

  async evalAssign(expr: AssignExpr, env: Env): Promise<LumiValue> {
    const target = expr.target;
    const binOp: string | null = expr.op === "=" ? null : (expr.op.slice(0, -1) as AssignOp);
    if (target.kind === "Ident") {
      if (binOp === null) {
        const value = await this.evalExpr(expr.value, env);
        if (!env.assign(target.name, value)) {
          throw this.error(
            `Cannot assign to undefined variable '${target.name}'.`,
            target.pos,
            `Declare it first: let ${target.name} = ...`,
          );
        }
        return value;
      }
      const current = env.lookup(target.name);
      if (current === undefined) {
        throw this.error(
          `Cannot assign to undefined variable '${target.name}'.`,
          target.pos,
          `Declare it first: let ${target.name} = ...`,
        );
      }
      const rhs = await this.evalExpr(expr.value, env);
      const next = this.applyBinary(binOp, current, rhs, expr.pos);
      env.assign(target.name, next);
      return next;
    }
    if (target.kind === "Index") {
      const obj = await this.evalExpr(target.object, env);
      const idx = await this.evalExpr(target.index, env);
      if (binOp === null) {
        const value = await this.evalExpr(expr.value, env);
        this.setIndex(obj, idx, value, expr.pos);
        return value;
      }
      const current = this.getIndex(obj, idx, expr.pos);
      const rhs = await this.evalExpr(expr.value, env);
      const next = this.applyBinary(binOp, current, rhs, expr.pos);
      this.setIndex(obj, idx, next, expr.pos);
      return next;
    }
    if (target.kind === "Member") {
      const obj = await this.evalExpr(target.object, env);
      if (binOp === null) {
        const value = await this.evalExpr(expr.value, env);
        this.setMember(obj, target.name, value, expr.pos);
        return value;
      }
      const current = this.getMember(obj, target.name, target.pos);
      const rhs = await this.evalExpr(expr.value, env);
      const next = this.applyBinary(binOp, current, rhs, expr.pos);
      this.setMember(obj, target.name, next, expr.pos);
      return next;
    }
    throw this.error("Invalid assignment target.", expr.pos);
  }

  applyBinary(op: string, a: LumiValue, b: LumiValue, pos: Pos): LumiValue {
    switch (op) {
      case "==":
        return lumiEquals(a, b);
      case "!=":
        return !lumiEquals(a, b);
      case "in":
        return this.evalIn(a, b, pos);
      case "+": {
        if (typeof a === "number" && typeof b === "number") return a + b;
        if (typeof a === "string" && typeof b === "string") return a + b;
        if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
        const hint =
          typeof a === "string" || typeof b === "string"
            ? "Use str(...) to convert a value to a string, or num(...) to convert a string to a number."
            : "Both operands must be numbers, or both strings, or both lists.";
        throw this.error(`Operator '+' is not defined for ${typeName(a)} and ${typeName(b)}.`, pos, hint);
      }
      case "-":
      case "*":
      case "/":
      case "%":
      case "**": {
        if (typeof a !== "number" || typeof b !== "number") {
          throw this.error(
            `Operator '${op}' requires two numbers, got ${typeName(a)} and ${typeName(b)}.`,
            pos,
            "Use num(...) to convert strings to numbers.",
          );
        }
        if ((op === "/" || op === "%") && b === 0) {
          throw this.error(
            op === "/" ? "Division by zero." : "Modulo by zero.",
            pos,
            "Check that the right-hand side is not 0.",
          );
        }
        if (op === "-") return a - b;
        if (op === "*") return a * b;
        if (op === "/") return a / b;
        if (op === "%") return ((a % b) + b) % b;
        const r = Math.pow(a, b);
        if (Number.isNaN(r)) throw this.error(`Operator '**' is undefined for ${a} ** ${b}.`, pos);
        if (!Number.isFinite(r)) throw this.error(`Operator '**' result is not finite for ${a} ** ${b}.`, pos);
        return r;
      }
      case "<":
      case "<=":
      case ">":
      case ">=": {
        if (typeof a === "number" && typeof b === "number") {
          return op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
        }
        if (typeof a === "string" && typeof b === "string") {
          return op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
        }
        throw this.error(
          `Cannot compare ${typeName(a)} and ${typeName(b)} with '${op}'.`,
          pos,
          "Both sides must be numbers or both strings.",
        );
      }
      default:
        throw this.error(`Unknown operator '${op}'.`, pos);
    }
  }

  evalIn(a: LumiValue, b: LumiValue, pos: Pos): boolean {
    if (Array.isArray(b)) return b.some((x) => lumiEquals(x, a));
    if (typeof b === "string") {
      if (typeof a !== "string") {
        throw this.error(`Operator 'in' on a string requires a string on the left, got ${typeName(a)}.`, pos);
      }
      return b.includes(a);
    }
    if (b instanceof Map) return typeof a === "string" && b.has(a);
    throw this.error(
      `Operator 'in' requires a list, string, or map on the right, got ${typeName(b)}.`,
      pos,
    );
  }

  // ------------------------------------------------------------- indexing

  getMember(obj: LumiValue, name: string, pos: Pos): LumiValue {
    if (obj === null) {
      throw this.error(
        `Cannot read property '${name}' of null.`,
        pos,
        "Check the value, or use '??' to provide a default.",
      );
    }
    if (obj instanceof Map) {
      if (obj.has(name)) return obj.get(name)!;
      if (name === "length") return obj.size;
      const method = mapMethods.get(name);
      if (method) return bindMethod(obj, method);
      return null;
    }
    if (Array.isArray(obj)) {
      if (name === "length") return obj.length;
      const method = listMethods.get(name);
      if (method) return bindMethod(obj, method);
      const guess = suggestName(name, [...listMethods.keys(), "length"]);
      throw this.error(
        `List has no member '${name}'.`,
        pos,
        guess
          ? `Did you mean '${guess}'?`
          : "Available: length, map, filter, reduce, join, push, pop, slice, sort, reverse, contains, index_of.",
      );
    }
    if (typeof obj === "string") {
      if (name === "length") return stringLengthOf(obj);
      const method = stringMethods.get(name);
      if (method) return bindMethod(obj, method);
      const guess = suggestName(name, [...stringMethods.keys(), "length"]);
      throw this.error(
        `String has no member '${name}'.`,
        pos,
        guess
          ? `Did you mean '${guess}'?`
          : "Available: length, split, trim, upper, lower, contains, starts_with, ends_with, replace, slice, index_of, repeat, chars, lines.",
      );
    }
    if (obj instanceof LumiFunction || obj instanceof BuiltinFunction) {
      if (name === "name") return obj.name ?? "<anonymous>";
      throw this.error(`Function has no member '${name}'.`, pos, "Functions only expose the 'name' property.");
    }
    throw this.error(`Cannot read property '${name}' from a ${typeName(obj)}.`, pos);
  }

  setMember(obj: LumiValue, name: string, value: LumiValue, pos: Pos): void {
    if (obj instanceof Map) {
      obj.set(name, value);
      return;
    }
    if (obj === null) throw this.error(`Cannot set property '${name}' on null.`, pos);
    throw this.error(
      `Cannot set property '${name}' on a ${typeName(obj)}.`,
      pos,
      "Only maps support property assignment.",
    );
  }

  normalizeIndex(len: number, index: LumiValue, what: string, pos: Pos): number {
    if (typeof index !== "number" || !Number.isInteger(index)) {
      const shown = typeof index === "number" ? String(index) : typeName(index);
      throw this.error(`${what} index must be an integer, got ${shown}.`, pos);
    }
    const idx = index < 0 ? len + index : index;
    if (idx < 0 || idx >= len) {
      throw this.error(
        `${what} index ${index} is out of range (length ${len}).`,
        pos,
        len === 0
          ? "The collection is empty."
          : `Valid indices: 0..${len - 1} (negative indices count from the end).`,
      );
    }
    return idx;
  }

  getIndex(obj: LumiValue, index: LumiValue, pos: Pos): LumiValue {
    if (Array.isArray(obj)) {
      return obj[this.normalizeIndex(obj.length, index, "List", pos)];
    }
    if (typeof obj === "string") {
      const chars = Array.from(obj);
      return chars[this.normalizeIndex(chars.length, index, "String", pos)];
    }
    if (obj instanceof Map) {
      if (typeof index !== "string") {
        throw this.error(`Map keys must be strings, got ${typeName(index)}.`, pos);
      }
      return obj.has(index) ? obj.get(index)! : null;
    }
    if (obj === null) {
      throw this.error("Cannot index null.", pos, "Check the value, or use '??' to provide a default.");
    }
    throw this.error(
      `Cannot index a ${typeName(obj)} value.`,
      pos,
      "Indexing works on lists, strings, and maps.",
    );
  }

  setIndex(obj: LumiValue, index: LumiValue, value: LumiValue, pos: Pos): void {
    if (Array.isArray(obj)) {
      if (typeof index === "number" && Number.isInteger(index)) {
        const raw = index < 0 ? obj.length + index : index;
        if (raw === obj.length) {
          throw this.error(
            `List index ${index} is out of range (length ${obj.length}).`,
            pos,
            "Use push(list, value) to append an item.",
          );
        }
      }
      obj[this.normalizeIndex(obj.length, index, "List", pos)] = value;
      return;
    }
    if (obj instanceof Map) {
      if (typeof index !== "string") {
        throw this.error(`Map keys must be strings, got ${typeName(index)}.`, pos);
      }
      obj.set(index, value);
      return;
    }
    if (typeof obj === "string") {
      throw this.error(
        "Strings are immutable; cannot assign to an index.",
        pos,
        "Build a new string with replace(), slice(), or string concatenation.",
      );
    }
    if (obj === null) throw this.error("Cannot set an index on null.", pos);
    throw this.error(`Cannot set an index on a ${typeName(obj)} value.`, pos);
  }

  // ------------------------------------------------------------- functions

  /**
   * Decide whether an agent may call a tool. Precedence:
   *   deny policy  >  forceAsk  >  operator approve list / script auto_tools  >  host approver  >  deny.
   */
  async authorizeToolCall(
    name: string,
    description: string | null,
    args: LumiValue[],
    autoListed: boolean,
  ): Promise<ToolAuthorization> {
    const policy = this.toolPolicy;
    const emit = (allowed: boolean, reason: string): ToolAuthorization => {
      if (policy.onToolEvent) {
        try {
          policy.onToolEvent({ name, args, allowed, reason });
        } catch {
          // Audit callbacks must never break execution.
        }
      }
      return { allowed, reason };
    };

    const inSet = (rule: boolean | string[] | undefined, key: string): boolean => {
      if (rule === true) return true;
      if (Array.isArray(rule)) return rule.includes(key) || rule.includes("*");
      return false;
    };

    if (inSet(policy.deny, name)) {
      return emit(false, "denied by operator policy (--deny-tools)");
    }

    const forced = inSet(policy.forceAsk, name);
    if (!forced) {
      if (inSet(policy.approve, name)) {
        return emit(true, "approved by operator policy (--approve-tools)");
      }
      if (autoListed) {
        return emit(true, "auto_tools in agent config");
      }
    }

    if (policy.approver) {
      let ok = false;
      try {
        ok = await policy.approver({ name, description, args });
      } catch {
        ok = false;
      }
      return ok
        ? emit(true, "approved by host approver")
        : emit(false, "rejected by approver");
    }

    return emit(
      false,
      forced
        ? "operator policy requires approval for this tool, and no approver is available"
        : "requires approval (not approved by operator; use --approve-tools=<name> or approve interactively)",
    );
  }

  // --------------------------------------------------------------- modules

  async execImport(stmt: ImportStmt, env: Env): Promise<LumiValue> {
    const spec = stmt.from;
    if (!spec.startsWith("./") && !spec.startsWith("../")) {
      throw this.error(
        `Import specifier must be a relative path starting with "./" or "../", got "${spec}".`,
        stmt.fromPos,
        'Use a relative module path such as "./math.tsumu" or "../shared/utils.tsumu".',
      );
    }
    if (!spec.endsWith(".tsumu")) {
      throw this.error(
        `Import specifier must end with ".tsumu", got "${spec}".`,
        stmt.fromPos,
        "Tsumu modules are files with the .tsumu extension.",
      );
    }

    const cur = this.currentModule;
    const baseDir = cur.id !== null ? path.dirname(cur.id) : this.cwd;
    const absResolved = path.resolve(baseDir, spec);
    const canonicalTarget = canonicalizePath(absResolved, this.cwd);

    // Module boundary: the entry script's directory tree, or any path granted via --allow-read.
    let allowed = isWithinPath(canonicalTarget, this.moduleRoot);
    if (!allowed) allowed = this.caps.checkRead(absResolved) === null;
    if (!allowed) {
      throw this.error(
        `Import denied: "${spec}" resolves outside the entry directory.`,
        stmt.fromPos,
        `By default, modules can only be imported from inside ${this.displayPath(this.moduleRoot)} (the entry script's directory). Grant --allow-read=<path> to allow imports under that path, or move the module inside the entry directory.`,
      );
    }

    const exportsMap = await this.loadModule(canonicalTarget, spec, stmt);

    if (stmt.spec.kind === "namespace") {
      const ns: LumiMap = new Map();
      for (const [k, v] of exportsMap) ns.set(k, v);
      const alias = stmt.spec.alias;
      if (env !== this.globals && env.vars.has(alias)) {
        throw this.error(
          `Import name '${alias}' conflicts with an existing binding.`,
          stmt.spec.pos,
          "Use 'as' to choose a different namespace name.",
        );
      }
      env.define(alias, ns);
      return null;
    }

    const seen = new Set<string>();
    for (const item of stmt.spec.items) {
      if (seen.has(item.local)) {
        throw this.error(`Duplicate import name '${item.local}' in the same import.`, item.pos);
      }
      seen.add(item.local);
      if (!exportsMap.has(item.imported)) {
        const avail = [...exportsMap.keys()].sort();
        throw this.error(
          `Module "${spec}" does not export '${item.imported}'.`,
          item.pos,
          avail.length > 0
            ? `Available exports: ${avail.join(", ")}.`
            : "This module has no exports. Add 'export' to a top-level let, fn, or tool declaration.",
        );
      }
      if (env !== this.globals && env.vars.has(item.local)) {
        throw this.error(
          `Import name '${item.local}' conflicts with an existing binding.`,
          item.pos,
          `Use 'as' to import it under a different name, e.g. import { ${item.imported} as ${item.local}_2 } from "${spec}".`,
        );
      }
      // Imported bindings are copies of the exported values at import time.
      env.define(item.local, exportsMap.get(item.imported)!);
    }
    return null;
  }

  private async loadModule(
    id: string,
    specifier: string,
    importStmt: ImportStmt,
  ): Promise<Map<string, LumiValue>> {
    const existing = this.modules.get(id);
    if (existing) {
      if (existing.state === "loading") {
        const startIdx = this.moduleStack.indexOf(existing);
        const chain = (startIdx >= 0 ? this.moduleStack.slice(startIdx) : []).map((r) => r.filename);
        chain.push(existing.filename);
        throw this.error(
          `Circular import detected: ${chain.join(" -> ")}.`,
          importStmt.fromPos,
          "Break the cycle by moving shared code into a third module or by removing the back-import.",
        );
      }
      // Already evaluated: return cached exports (side effects run only once).
      return existing.exports;
    }

    let source: string;
    try {
      source = fs.readFileSync(id, "utf8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw this.error(
          `Cannot load imported module "${specifier}": file not found.`,
          importStmt.fromPos,
          `Resolved path: ${id}`,
        );
      }
      throw this.error(
        `Cannot read imported module "${specifier}": ${e instanceof Error ? e.message : String(e)}`,
        importStmt.fromPos,
      );
    }

    const filename = this.displayPath(id);
    const parentCtx = this.currentModule;
    const importTrace: ImportTraceEntry[] = [
      ...parentCtx.importTrace,
      {
        filename: parentCtx.filename,
        source: parentCtx.source,
        pos: importStmt.pos,
        specifier,
      },
    ];

    let program: Program;
    try {
      program = parseProgram(source);
    } catch (e) {
      if (e instanceof LumiSyntaxError) {
        e.moduleInfo = { filename, source };
        e.importTrace = importTrace;
      }
      throw e;
    }

    const record: ModuleRecord = {
      id,
      filename,
      env: new Env(this.globals),
      exports: new Map(),
      state: "loading",
    };
    this.modules.set(id, record);
    this.moduleStack.push(record);
    const prevCtx = this.currentModule;
    this.currentModule = { id, filename, source, importTrace, record };
    let loaded = false;
    try {
      await this.execStmts(program.body, record.env);
      record.state = "loaded";
      loaded = true;
      return record.exports;
    } catch (e) {
      if (e instanceof ReturnSignal) {
        throw this.error("'return' can only be used inside a function.", e.pos);
      }
      if (e instanceof BreakSignal) {
        throw this.error("'break' can only be used inside a loop.", e.pos);
      }
      if (e instanceof ContinueSignal) {
        throw this.error("'continue' can only be used inside a loop.", e.pos);
      }
      if (e instanceof UserThrow) {
        const err = new LumiRuntimeError(`Uncaught error: ${toDisplay(e.value)}`, e.pos, e.frames);
        err.moduleInfo = e.moduleInfo ?? { filename, source };
        err.importTrace = e.importTrace;
        throw err;
      }
      throw e;
    } finally {
      this.currentModule = prevCtx;
      const idx = this.moduleStack.lastIndexOf(record);
      if (idx >= 0) this.moduleStack.splice(idx, 1);
      if (!loaded) this.modules.delete(id);
    }
  }

  async callValue(callee: LumiValue, args: LumiValue[], pos: Pos): Promise<LumiValue> {
    if (callee instanceof LumiFunction) return await this.callLumi(callee, args, pos);
    if (callee instanceof BuiltinFunction) {
      const ctx: BuiltinContext = {
        pos,
        call: (fn, callArgs) => this.callValue(fn, callArgs, pos),
        error: (message, hint) => this.error(message, pos, hint ?? null),
        output: this.output,
        caps: this.caps,
        mcp: this.mcp,
        authorizeToolCall: (name, description, toolArgs, autoListed) =>
          this.authorizeToolCall(name, description, toolArgs, autoListed),
      };
      return await callee.impl(args, ctx);
    }
    let hint: string | null = "Only functions can be called with (...).";
    if (callee === null) {
      hint = "The value is null. Check for a missing map key or an early return without a value.";
    }
    throw this.error(`Cannot call a ${typeName(callee)} value as a function.`, pos, hint);
  }

  async callLumi(f: LumiFunction, args: LumiValue[], pos: Pos): Promise<LumiValue> {
    if (this.frames.length >= 500) {
      throw this.error("Maximum call depth exceeded (500).", pos, "Check for infinite recursion.");
    }
    if (args.length !== f.params.length) {
      const expected = f.params.length;
      const label = f.isTool ? "Tool" : "Function";
      const display = f.name ?? "<anonymous>";
      let detail = "";
      if (args.length < expected) {
        const missing = f.params
          .slice(args.length)
          .map((p) => p.name)
          .join(", ");
        detail = ` Missing: ${missing}.`;
      } else {
        const extra = args.length - expected;
        detail = ` Received ${extra} extra argument${extra === 1 ? "" : "s"}.`;
      }
      throw this.error(
        `${label} '${display}' expects ${expected} argument${expected === 1 ? "" : "s"}, got ${args.length}.${detail}`,
        pos,
      );
    }
    const callEnv = new Env(f.closure);
    for (let i = 0; i < f.params.length; i++) {
      callEnv.define(f.params[i].name, args[i]);
    }
    const callerCtx = this.currentModule;
    this.frames.push({ name: f.name ?? "<anonymous>", pos, filename: callerCtx.filename });
    const prevCtx = this.currentModule;
    if (f.moduleInfo) {
      this.currentModule = {
        id: null,
        filename: f.moduleInfo.filename,
        source: f.moduleInfo.source,
        importTrace: f.importTrace,
        record: null,
      };
    }
    try {
      if (f.body.kind === "expr") {
        return await this.evalExpr(f.body.expr, callEnv);
      }
      try {
        await this.execStmts(f.body.stmts, callEnv);
      } catch (e) {
        if (e instanceof ReturnSignal) return e.value;
        throw e;
      }
      return null;
    } catch (e) {
      if (e instanceof BreakSignal) {
        throw this.error("'break' can only be used inside a loop.", e.pos);
      }
      if (e instanceof ContinueSignal) {
        throw this.error("'continue' can only be used inside a loop.", e.pos);
      }
      throw e;
    } finally {
      this.currentModule = prevCtx;
      this.frames.pop();
    }
  }
}
