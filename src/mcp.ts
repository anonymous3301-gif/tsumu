// MCP (Model Context Protocol) client for Tsumu — stdio transport, tools only.
//
// Scope (v0.3): initialize, notifications/initialized, tools/list, tools/call.
// Not implemented: resources, prompts, sampling, elicitation, Streamable HTTP, OAuth.
//
// Security model (see docs/SECURITY.md):
// - Server commands come only from operator config (--mcp=config.json or InterpreterOptions.mcpServers).
//   Scripts can reference server names but never choose commands, and servers are spawned lazily
//   only when the script calls mcp.connect(name).
// - Every MCP tool call goes through the same approval pipeline as Tsumu tools, under the canonical
//   name "mcp:<server>/<tool>". MCP tools are never part of an agent's auto_tools.
// - Arguments are validated against inputSchema; server output is untrusted and size-capped.

import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { BuiltinFunction, fromPlainValue, toPlainValue, typeName } from "./values.ts";
import type { BuiltinContext, LumiMap, LumiValue } from "./values.ts";
import { validateToolArgumentsSchema } from "./schema.ts";
import { VERSION } from "./version.ts";

// ------------------------------------------------------------------ constants

const PROTOCOL_VERSION = "2025-06-18";
const SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
export const MCP_MAX_STDOUT_LINE_CHARS = 8 * 1024 * 1024;
export const MCP_MAX_STDERR_TAIL_CHARS = 8 * 1024;
export const MCP_MAX_RESULT_CHARS = 256 * 1024;
export const MCP_RESULT_TRUNCATED_SUFFIX = "\n...[truncated by Tsumu: MCP result exceeded 256 KiB]";
const MAX_TOOL_PAGES = 10;
const MAX_TOOLS = 256;

const SAFE_ENV_NAMES = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "TEMP", "TMP", "TMPDIR",
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SHELL", "LANG", "LC_ALL", "TERM",
]);

export class McpError extends Error {
  hint: string | null;
  constructor(message: string, hint: string | null = null) {
    super(message);
    this.name = "McpError";
    this.hint = hint;
  }
}

// ------------------------------------------------------------------- config

export interface McpServerConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string | null;
  timeoutMs: number;
  startupTimeoutMs: number;
  inheritEnv: boolean;
}

const ALLOWED_SERVER_KEYS = new Set([
  "command", "args", "env", "cwd", "timeout_ms", "startup_timeout_ms", "inherit_env",
]);

/** Parse the "servers" map of an MCP config object (see docs/LANGUAGE.md). */
export function parseMcpServers(raw: unknown, source = "mcpServers"): Record<string, McpServerConfig> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new McpError(`${source}: "servers" must be an object mapping server names to definitions.`);
  }
  const out: Record<string, McpServerConfig> = {};
  for (const [name, def] of Object.entries(raw as Record<string, unknown>)) {
    if (!SERVER_NAME_RE.test(name)) {
      throw new McpError(`${source}: invalid MCP server name '${name}'. Use letters, digits, '_' and '-' only.`);
    }
    out[name] = parseServerDef(name, def, source);
  }
  return out;
}

function parseServerDef(name: string, def: unknown, source: string): McpServerConfig {
  const fail = (msg: string): never => {
    throw new McpError(`${source}: MCP server '${name}': ${msg}`);
  };
  if (!def || typeof def !== "object" || Array.isArray(def)) fail("definition must be an object.");
  const d = def as Record<string, unknown>;
  for (const k of Object.keys(d)) {
    if (!ALLOWED_SERVER_KEYS.has(k)) {
      fail(`unknown option '${k}'. Allowed: command, args, env, cwd, timeout_ms, startup_timeout_ms, inherit_env.`);
    }
  }
  if (typeof d.command !== "string" || d.command.trim() === "") fail("'command' must be a non-empty string.");
  if (d.args !== undefined) {
    if (!Array.isArray(d.args) || !d.args.every((a) => typeof a === "string")) {
      fail("'args' must be a list of strings.");
    }
  }
  if (d.env !== undefined) {
    if (!d.env || typeof d.env !== "object" || Array.isArray(d.env)) {
      fail("'env' must be an object of string values.");
    }
    for (const [k, v] of Object.entries(d.env as Record<string, unknown>)) {
      if (typeof v !== "string") fail(`'env.${k}' must be a string.`);
    }
  }
  if (d.cwd !== undefined && typeof d.cwd !== "string") fail("'cwd' must be a string.");
  const readPositive = (key: string, fallback: number): number => {
    if (d[key] === undefined) return fallback;
    const v = d[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      fail(`'${key}' must be a positive number of milliseconds.`);
    }
    return v as number;
  };
  if (d.inherit_env !== undefined && typeof d.inherit_env !== "boolean") {
    fail("'inherit_env' must be true or false.");
  }
  return {
    command: d.command as string,
    args: d.args ? [...(d.args as string[])] : [],
    env: d.env ? { ...(d.env as Record<string, string>) } : {},
    cwd: d.cwd !== undefined ? path.resolve(process.cwd(), d.cwd as string) : null,
    timeoutMs: readPositive("timeout_ms", DEFAULT_TIMEOUT_MS),
    startupTimeoutMs: readPositive("startup_timeout_ms", DEFAULT_STARTUP_TIMEOUT_MS),
    inheritEnv: d.inherit_env === true,
  };
}

/** Load an MCP config JSON file: { "servers": { "<name>": { "command": ..., "args": [...] } } } */
export function loadMcpServerFile(file: string): Record<string, McpServerConfig> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new McpError(`cannot read MCP config '${file}': ${e instanceof Error ? e.message : String(e)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new McpError(`MCP config '${file}' is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new McpError(`MCP config '${file}' must be a JSON object with a "servers" map.`);
  }
  const root = data as Record<string, unknown>;
  if (root.servers === undefined) {
    throw new McpError(`MCP config '${file}' is missing "servers".`);
  }
  return parseMcpServers(root.servers, `MCP config '${file}'`);
}

function buildChildEnv(cfg: McpServerConfig): Record<string, string> {
  const env: Record<string, string> = {};
  if (cfg.inheritEnv) {
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") env[k] = v;
    }
  } else {
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string" && SAFE_ENV_NAMES.has(k.toUpperCase())) env[k] = v;
    }
  }
  for (const [k, v] of Object.entries(cfg.env)) env[k] = v;
  return env;
}

// ---------------------------------------------------------------- tool names

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: unknown;
}

/** Policy / audit identifier: "mcp:<server>/<tool>". */
export function mcpCanonicalName(server: string, tool: string): string {
  return `mcp:${server}/${tool}`;
}

/** Model-facing OpenAI-compatible function name: "mcp__<server>__<tool>" (sanitized, max 60 chars). */
export function mcpExposedName(server: string, tool: string): string {
  const sanitize = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_");
  const base = `mcp__${sanitize(server)}__${sanitize(tool)}`;
  if (base.length <= 60) return base;
  const hash = createHash("sha1").update(base).digest("hex").slice(0, 6);
  return base.slice(0, 53) + "_" + hash;
}

// ------------------------------------------------------------------ results

function capResultText(text: string): string {
  if (text.length <= MCP_MAX_RESULT_CHARS) return text;
  return text.slice(0, MCP_MAX_RESULT_CHARS) + MCP_RESULT_TRUNCATED_SUFFIX;
}

/** Convert an MCP tools/call result into text for the model / caller. */
export function extractMcpResult(result: unknown): { text: string; isError: boolean } {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    const text = typeof result === "string" ? result : JSON.stringify(result);
    return { text: capResultText(text ?? ""), isError: false };
  }
  const r = result as Record<string, unknown>;
  const isError = r.isError === true;
  const parts: string[] = [];
  if (Array.isArray(r.content)) {
    for (const item of r.content) {
      if (item && typeof item === "object" && (item as any).type === "text" && typeof (item as any).text === "string") {
        parts.push((item as any).text);
      } else {
        try {
          parts.push(JSON.stringify(item));
        } catch {
          parts.push(String(item));
        }
      }
    }
  }
  let text = parts.join("\n");
  if (text === "" && r.structuredContent !== undefined) text = JSON.stringify(r.structuredContent);
  if (text === "") text = JSON.stringify(r);
  return { text: capResultText(text ?? ""), isError };
}

// --------------------------------------------------------------- connection

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

const liveConnections = new Set<McpConnection>();
let exitHookInstalled = false;

function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const c of [...liveConnections]) c.killSync();
  });
}

export class McpConnection {
  name: string;
  config: McpServerConfig;
  tools: McpToolInfo[];
  private child: ChildProcessWithoutNullStreams | null;
  private nextId: number;
  private pending: Map<number, PendingRequest>;
  private stdoutBuf: string;
  private stderrTail: string;
  private alive: boolean;
  private closing: boolean;

  constructor(name: string, config: McpServerConfig) {
    this.name = name;
    this.config = config;
    this.tools = [];
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuf = "";
    this.stderrTail = "";
    this.alive = false;
    this.closing = false;
  }

  isAlive(): boolean {
    return this.alive;
  }

  pid(): number | undefined {
    return this.child?.pid;
  }

  async start(): Promise<void> {
    ensureExitHook();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.config.command, this.config.args, {
        cwd: this.config.cwd ?? undefined,
        env: buildChildEnv(this.config),
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (e) {
      throw new McpError(
        `MCP server '${this.name}' failed to start: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    this.child = child;
    this.alive = true;
    this.closing = false;
    liveConnections.add(this);

    child.stdin.on("error", () => {
      // EPIPE etc. are surfaced through the exit handler.
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail += chunk;
      if (this.stderrTail.length > MCP_MAX_STDERR_TAIL_CHARS) {
        this.stderrTail = this.stderrTail.slice(-MCP_MAX_STDERR_TAIL_CHARS);
      }
    });
    child.on("error", (err) => {
      this.fail(`MCP server '${this.name}' process error: ${err.message}`);
    });
    child.on("exit", (code, signal) => {
      if (this.closing) {
        this.cleanup();
        return;
      }
      const how = signal ? `signal ${signal}` : `code ${code}`;
      this.fail(`MCP server '${this.name}' exited unexpectedly (${how}).`);
    });

    // Wait until the process has actually spawned (or failed to spawn).
    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(new McpError(`MCP server '${this.name}' failed to start: ${err.message}`));
      };
      const cleanup = () => {
        child.off("spawn", onSpawn);
        child.off("error", onError);
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });

    try {
      const init = await this.request(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "tsumu", version: VERSION },
        },
        this.config.startupTimeoutMs,
      );
      if (!init || typeof init !== "object") {
        throw new McpError(`MCP server '${this.name}' returned an invalid initialize result.`);
      }
      this.notify("notifications/initialized", {});
      await this.refreshTools(this.config.startupTimeoutMs);
    } catch (e) {
      this.close();
      if (e instanceof McpError) throw e;
      throw new McpError(
        `MCP server '${this.name}' initialize failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private writeRaw(message: Record<string, unknown>): boolean {
    if (!this.child || !this.alive) return false;
    try {
      this.child.stdin.write(JSON.stringify(message) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.alive || !this.child) {
        reject(
          new McpError(
            `MCP server '${this.name}' is not running.`,
            `Call mcp.connect('${this.name}') again to restart it.`,
          ),
        );
        return;
      }
      const id = this.nextId++;
      const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
      if (params !== undefined) message.params = params;
      const timer = setTimeout(() => {
        // A timed-out server may be wedged: stop it and fail all pending requests.
        this.fail(
          `MCP server '${this.name}': request '${method}' timed out after ${timeoutMs} ms; the server was stopped.`,
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      if (!this.writeRaw(message)) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new McpError(`MCP server '${this.name}': could not send request '${method}' (process is not running).`));
      }
    });
  }

  private notify(method: string, params: unknown): void {
    const message: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    this.writeRaw(message);
  }

  private onStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let idx: number;
    while ((idx = this.stdoutBuf.indexOf("\n")) >= 0) {
      let line = this.stdoutBuf.slice(0, idx);
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (line.length > MCP_MAX_STDOUT_LINE_CHARS) {
        this.fail(
          `MCP server '${this.name}' exceeded the stdout buffer limit (${MCP_MAX_STDOUT_LINE_CHARS} characters in one line); the server was stopped.`,
        );
        return;
      }
      line = line.trim();
      if (line !== "") this.onLine(line);
      if (!this.alive) return;
    }
    if (this.stdoutBuf.length > MCP_MAX_STDOUT_LINE_CHARS) {
      this.fail(
        `MCP server '${this.name}' exceeded the stdout buffer limit (${MCP_MAX_STDOUT_LINE_CHARS} characters without a newline); the server was stopped.`,
      );
    }
  }

  private onLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // Non-JSON stdout noise is ignored (stderr is for logs; stdout is protocol-only).
    }
    if (!msg || typeof msg !== "object") return;

    // Server-initiated requests (sampling / elicitation / roots) are not supported: answer with an error.
    if (typeof msg.method === "string" && typeof msg.id !== "undefined") {
      this.writeRaw({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Method not supported by Tsumu MCP client" },
      });
      return;
    }

    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error && typeof msg.error === "object") {
        const em = typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
        const code = msg.error.code !== undefined ? ` (code ${msg.error.code})` : "";
        p.reject(new McpError(`MCP server '${this.name}': '${p.method}' failed: ${em}${code}`));
      } else {
        p.resolve(msg.result);
      }
    }
    // Server notifications are ignored in v0.3.
  }

  private stderrSuffix(): string {
    const tail = this.stderrTail.trim();
    if (tail === "") return "";
    return `\nMCP server stderr (tail):\n${tail.slice(-2000)}`;
  }

  /** Mark the connection dead, reject all pending requests, and stop the child process. */
  private fail(reason: string): void {
    if (!this.alive && this.pending.size === 0) return;
    this.alive = false;
    this.closing = true;
    const err = new McpError(`${reason}${this.stderrSuffix()}`);
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.killChild();
  }

  private killChild(): void {
    const child = this.child;
    if (!child) return;
    try {
      child.kill();
    } catch {
      // best effort
    }
  }

  private cleanup(): void {
    liveConnections.delete(this);
    this.child = null;
  }

  /** Best-effort synchronous kill for process exit. */
  killSync(): void {
    this.killChild();
  }

  close(): void {
    this.closing = true;
    this.alive = false;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reject(new McpError(`MCP server '${this.name}' connection closed.`));
    }
    this.killChild();
    liveConnections.delete(this);
  }

  private async refreshTools(timeoutMs: number): Promise<void> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined = undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const params: Record<string, unknown> = {};
      if (cursor !== undefined) params.cursor = cursor;
      const result = await this.request("tools/list", params, timeoutMs);
      if (!result || typeof result !== "object" || !Array.isArray((result as any).tools)) {
        throw new McpError(`MCP server '${this.name}' returned an invalid tools/list result.`);
      }
      for (const raw of (result as any).tools) {
        if (!raw || typeof raw !== "object" || typeof raw.name !== "string" || raw.name === "") continue;
        if (tools.length >= MAX_TOOLS) {
          throw new McpError(`MCP server '${this.name}' exposes more than ${MAX_TOOLS} tools.`);
        }
        tools.push({
          name: raw.name,
          description: typeof raw.description === "string" ? raw.description : "",
          inputSchema:
            raw.inputSchema && typeof raw.inputSchema === "object" ? raw.inputSchema : { type: "object" },
        });
      }
      const next = (result as any).nextCursor;
      if (typeof next === "string" && next !== "") {
        cursor = next;
        if (page === MAX_TOOL_PAGES - 1) {
          throw new McpError(
            `MCP server '${this.name}' returned too many tools/list pages (limit ${MAX_TOOL_PAGES}).`,
          );
        }
      } else {
        cursor = undefined;
        break;
      }
    }
    this.tools = tools;
  }

  findTool(toolName: string): McpToolInfo | undefined {
    return this.tools.find((t) => t.name === toolName);
  }

  async callTool(toolName: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    if (!this.alive) {
      throw new McpError(
        `MCP server '${this.name}' is not running.`,
        `Call mcp.connect('${this.name}') again to restart it.`,
      );
    }
    const result = await this.request(
      "tools/call",
      { name: toolName, arguments: args },
      this.config.timeoutMs,
    );
    return extractMcpResult(result);
  }
}

// ------------------------------------------------------------------ manager

export class McpManager {
  configs: Record<string, McpServerConfig>;
  connections: Map<string, McpConnection>;

  constructor(configs: Record<string, McpServerConfig> = {}) {
    this.configs = { ...configs };
    this.connections = new Map();
  }

  serverNames(): string[] {
    return Object.keys(this.configs).sort();
  }

  async connect(name: string): Promise<McpConnection> {
    const existing = this.connections.get(name);
    if (existing && existing.isAlive()) return existing;
    this.connections.delete(name);
    const cfg = this.configs[name];
    if (!cfg) {
      throw new McpError(
        `MCP server '${name}' is not enabled.`,
        `Add it to a JSON config file and start Tsumu with --mcp=<file> (or configure mcpServers when embedding Tsumu). Enabled servers: ${this.serverNames().join(", ") || "(none)"}.`,
      );
    }
    const conn = new McpConnection(name, cfg);
    await conn.start();
    this.connections.set(name, conn);
    return conn;
  }

  disconnect(name: string): boolean {
    const conn = this.connections.get(name);
    if (!conn) return false;
    conn.close();
    this.connections.delete(name);
    return true;
  }

  dispose(): void {
    for (const conn of this.connections.values()) conn.close();
    this.connections.clear();
  }
}

// ------------------------------------------------------------------ builtins

const MCP_CLIENT_MARK = Symbol.for("tsumu.mcp.client");

/** Return the underlying McpConnection for a handle produced by mcp.connect(), or null. */
export function getMcpConnection(value: LumiValue): McpConnection | null {
  if (!(value instanceof Map)) return null;
  const conn = (value as any)[MCP_CLIENT_MARK];
  return conn instanceof McpConnection ? conn : null;
}

function arity(name: string, args: LumiValue[], min: number, max: number, ctx: BuiltinContext): void {
  if (args.length < min || args.length > max) {
    const expected =
      min === max ? `${min} argument${min === 1 ? "" : "s"}` : `${min} to ${max} arguments`;
    throw ctx.error(`${name}() expects ${expected}, got ${args.length}.`);
  }
}

function wrapMcpError(ctx: BuiltinContext, e: unknown): never {
  if (e instanceof McpError) throw ctx.error(e.message, e.hint ?? undefined);
  throw e;
}

export function createMcpModule(): { mcp: LumiMap } {
  const serversFn = new BuiltinFunction("mcp.servers", (args, ctx) => {
    arity("mcp.servers", args, 0, 0, ctx);
    return ctx.mcp.serverNames();
  });

  const connectFn = new BuiltinFunction("mcp.connect", async (args, ctx) => {
    arity("mcp.connect", args, 1, 1, ctx);
    const name = args[0];
    if (typeof name !== "string") {
      throw ctx.error(`mcp.connect() expects the server name to be a string, got ${typeName(name)}.`);
    }
    let conn: McpConnection;
    try {
      conn = await ctx.mcp.connect(name);
    } catch (e) {
      wrapMcpError(ctx, e);
    }
    const server = name;
    const handle: LumiMap = new Map();
    handle.set("server", server);
    handle.set(
      "tools",
      conn.tools.map((t) =>
        fromPlainValue({ name: t.name, description: t.description, input_schema: t.inputSchema }),
      ),
    );
    const callFn = new BuiltinFunction("mcp.call", async (callArgs, callCtx) => {
      arity("mcp.call", callArgs, 1, 2, callCtx);
      const toolName = callArgs[0];
      if (typeof toolName !== "string") {
        throw callCtx.error(`mcp.call() expects the tool name to be a string, got ${typeName(toolName)}.`);
      }
      let argMap: LumiMap;
      if (callArgs.length >= 2 && callArgs[1] !== null) {
        if (!(callArgs[1] instanceof Map)) {
          throw callCtx.error(`mcp.call() expects arguments to be a map, got ${typeName(callArgs[1])}.`);
        }
        argMap = callArgs[1];
      } else {
        argMap = new Map();
      }
      const tool = conn.findTool(toolName);
      const canonical = mcpCanonicalName(server, toolName);
      if (!tool) {
        const available = conn.tools.map((t) => t.name).join(", ") || "(none)";
        throw callCtx.error(`MCP server '${server}' has no tool '${toolName}'.`, `Available tools: ${available}.`);
      }
      let plain: unknown;
      try {
        plain = toPlainValue(argMap);
      } catch (e) {
        throw callCtx.error(`mcp.call() arguments must be JSON-serializable: ${e instanceof Error ? e.message : String(e)}`);
      }
      const invalid = validateToolArgumentsSchema(tool.inputSchema, plain);
      if (invalid !== null) {
        throw callCtx.error(`Invalid arguments for MCP tool '${canonical}': ${invalid}.`);
      }
      const auth = await callCtx.authorizeToolCall(canonical, tool.description || null, [argMap], false);
      if (!auth.allowed) {
        throw callCtx.error(
          `Permission denied for MCP tool '${canonical}': ${auth.reason}.`,
          `Approve it with --approve-tools=${canonical} or approve interactively. MCP tools are never auto-approved by agent auto_tools.`,
        );
      }
      let res: { text: string; isError: boolean };
      try {
        res = await conn.callTool(toolName, plain as Record<string, unknown>);
      } catch (e) {
        wrapMcpError(callCtx, e);
      }
      if (res.isError) {
        throw callCtx.error(`MCP tool '${canonical}' returned an error: ${res.text}`);
      }
      return res.text;
    });
    handle.set("call", callFn);
    (handle as any)[MCP_CLIENT_MARK] = conn;
    return handle;
  });

  const disconnectFn = new BuiltinFunction("mcp.disconnect", (args, ctx) => {
    arity("mcp.disconnect", args, 1, 1, ctx);
    const name = args[0];
    if (typeof name !== "string") {
      throw ctx.error(`mcp.disconnect() expects the server name to be a string, got ${typeName(name)}.`);
    }
    return ctx.mcp.disconnect(name);
  });

  const mcp: LumiMap = new Map();
  mcp.set("servers", serversFn);
  mcp.set("connect", connectFn);
  mcp.set("disconnect", disconnectFn);
  return { mcp };
}
