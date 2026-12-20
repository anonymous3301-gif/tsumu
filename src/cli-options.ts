// CLI option parsing and security policy construction for Tsumu.

import type { CapabilityPolicy } from "./capabilities.ts";
import type { ToolPolicyOptions } from "./interpreter.ts";
import { McpError, loadMcpServerFile } from "./mcp.ts";
import type { McpServerConfig } from "./mcp.ts";
import { toRepr } from "./values.ts";

export interface CliOptions {
  allowRead: boolean | string[];
  allowWrite: boolean | string[];
  allowNet: boolean | string[];
  allowEnv: boolean | string[];
  approveTools: boolean | string[];
  forceAskTools: boolean | string[];
  denyTools: boolean | string[];
  traceTools: boolean;
  /** Paths passed via --mcp=<config.json> (operator opt-in for spawning those servers). */
  mcpConfigs: string[];
  _mcpServers?: Record<string, McpServerConfig>;
}

export class FlagError extends Error {}

export function defaultCliOptions(): CliOptions {
  return {
    allowRead: false,
    allowWrite: false,
    allowNet: false,
    allowEnv: false,
    approveTools: false,
    forceAskTools: false,
    denyTools: false,
    traceTools: false,
    mcpConfigs: [],
  };
}

function addList(current: boolean | string[], values: string[]): boolean | string[] {
  const set = new Set(Array.isArray(current) ? current : []);
  for (const v of values) set.add(v);
  return [...set];
}

/** undefined (bare flag) = all; "a,b" = list. */
function parseListValue(flag: string, rawValue: string | undefined): string[] | null {
  if (rawValue === undefined) return null;
  const items = rawValue
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (items.length === 0) {
    throw new FlagError(`Option '${flag}' needs a non-empty value, or no '=' to mean "all".`);
  }
  return items;
}

function applyListFlag(
  flag: string,
  rawValue: string | undefined,
  current: boolean | string[],
): boolean | string[] {
  const parsed = parseListValue(flag, rawValue);
  if (parsed === null) return true;
  if (current === true) return true;
  return addList(current, parsed);
}

/**
 * Parse leading --flags and mutate opts. Returns the remaining tokens.
 * A flag without '=' means "all" for that category (e.g. --allow-read).
 */
export function parseLeadingFlags(tokens: string[], opts: CliOptions): string[] {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok.startsWith("--")) break;
    // Leave help/version for the main dispatcher (they may follow other flags).
    if (tok === "--help" || tok === "--version") break;
    const eq = tok.indexOf("=");
    const name = eq >= 0 ? tok.slice(0, eq) : tok;
    const rawValue = eq >= 0 ? tok.slice(eq + 1) : undefined;
    switch (name) {
      case "--allow-all": {
        if (rawValue !== undefined) throw new FlagError("Option '--allow-all' does not take a value.");
        opts.allowRead = true;
        opts.allowWrite = true;
        opts.allowNet = true;
        opts.allowEnv = true;
        break;
      }
      case "--allow-read":
        opts.allowRead = applyListFlag(name, rawValue, opts.allowRead);
        break;
      case "--allow-write":
        opts.allowWrite = applyListFlag(name, rawValue, opts.allowWrite);
        break;
      case "--allow-net":
        opts.allowNet = applyListFlag(name, rawValue, opts.allowNet);
        break;
      case "--allow-env":
        opts.allowEnv = applyListFlag(name, rawValue, opts.allowEnv);
        break;
      case "--approve-tools":
        opts.approveTools = applyListFlag(name, rawValue, opts.approveTools);
        break;
      case "--ask-tools":
        opts.forceAskTools = applyListFlag(name, rawValue, opts.forceAskTools);
        break;
      case "--deny-tools":
        opts.denyTools = applyListFlag(name, rawValue, opts.denyTools);
        break;
      case "--trace-tools":
        if (rawValue !== undefined) throw new FlagError("Option '--trace-tools' does not take a value.");
        opts.traceTools = true;
        break;
      case "--mcp": {
        if (rawValue === undefined || rawValue.trim() === "") {
          throw new FlagError("Option '--mcp' needs a config file path, e.g. --mcp=mcp.json.");
        }
        opts.mcpConfigs.push(rawValue);
        break;
      }
      default:
        throw new FlagError(`Unknown option '${name}'. Run 'tsumu --help' to see available options.`);
    }
    i++;
  }
  return tokens.slice(i);
}

/**
 * Load the MCP server definitions from all --mcp=<file> configs (cached on opts).
 * Passing --mcp is the operator's explicit opt-in to spawn those server commands on demand.
 */
export function loadMcpServers(opts: CliOptions): Record<string, McpServerConfig> {
  if (opts._mcpServers) return opts._mcpServers;
  const merged: Record<string, McpServerConfig> = {};
  for (const file of opts.mcpConfigs) {
    let servers: Record<string, McpServerConfig>;
    try {
      servers = loadMcpServerFile(file);
    } catch (e) {
      if (e instanceof McpError) throw new FlagError(e.message);
      throw e;
    }
    for (const [name, cfg] of Object.entries(servers)) {
      if (Object.prototype.hasOwnProperty.call(merged, name)) {
        throw new FlagError(`MCP server '${name}' is defined more than once (while loading '${file}').`);
      }
      merged[name] = cfg;
    }
  }
  opts._mcpServers = merged;
  return merged;
}

export function capabilityPolicyFromOptions(opts: CliOptions): Partial<CapabilityPolicy> {
  return {
    read: opts.allowRead,
    write: opts.allowWrite,
    net: opts.allowNet,
    env: opts.allowEnv,
  };
}

/** Build a tool policy from CLI flags. The host approver (interactive prompt) is added by the caller. */
export function baseToolPolicy(opts: CliOptions): ToolPolicyOptions {
  const policy: ToolPolicyOptions = {
    approve: opts.approveTools,
    forceAsk: opts.forceAskTools,
    deny: opts.denyTools,
  };
  if (opts.traceTools) {
    policy.onToolEvent = (ev) => {
      const args = ev.args.map((a) => toRepr(a)).join(", ");
      process.stderr.write(
        `[tools] ${ev.allowed ? "ALLOW" : "DENY "} ${ev.name}(${args}) — ${ev.reason}\n`,
      );
    };
  }
  return policy;
}
