// Interactive REPL for Tsumu.

import * as readline from "node:readline";
import { Interpreter } from "./interpreter.ts";
import type { ToolPolicyOptions } from "./interpreter.ts";
import {
  LumiRuntimeError,
  LumiSyntaxError,
  formatRuntimeError,
  formatSyntaxError,
} from "./errors.ts";
import { toRepr } from "./values.ts";
import { VERSION } from "./version.ts";
import {
  FlagError,
  baseToolPolicy,
  capabilityPolicyFromOptions,
  defaultCliOptions,
  loadMcpServers,
} from "./cli-options.ts";
import type { CliOptions } from "./cli-options.ts";
import type { McpServerConfig } from "./mcp.ts";

const REPL_HELP = `Type Tsumu code and press Enter. Multi-line blocks continue automatically.

Commands:
  :help                 Show this help
  :approve <tool|all>   Allow a tool to run without asking for this session
  :revoke [tool|all]    Remove tool approvals
  :reset                Clear all variables, functions and tool approvals
  :quit                 Exit the REPL (also Ctrl+D)

Tool calls from agents that are not in auto_tools / --approve-tools are denied
in the REPL. Use :approve <name> (or --approve-tools on the command line).
MCP tools use their canonical name, e.g. :approve mcp:math/add

Examples:
  let x = 21
  x * 2
  [1, 2, 3] |> map(fn(n) => n * n) |> sum()
  """Multi-line
strings work too."""`;

interface ReplSession {
  interp: Interpreter;
  policy: ToolPolicyOptions;
}

function createSession(opts: CliOptions, mcpServers: Record<string, McpServerConfig>): ReplSession {
  const policy = baseToolPolicy(opts);
  const interp = new Interpreter({
    argv: [],
    caps: capabilityPolicyFromOptions(opts),
    toolPolicy: policy,
    mcpServers,
  });
  return { interp, policy };
}

/** Evaluate code. Returns true only if the code is incomplete and could continue on more lines. */
async function evaluate(interp: Interpreter, code: string, allowIncomplete: boolean): Promise<boolean> {
  try {
    const value = await interp.run(code, "<repl>");
    if (value !== null) console.log(toRepr(value));
    return false;
  } catch (e) {
    if (e instanceof LumiSyntaxError) {
      if (e.atEof && allowIncomplete) return true;
      console.error(formatSyntaxError(e, code, "<repl>"));
      return false;
    }
    if (e instanceof LumiRuntimeError) {
      console.error(formatRuntimeError(e, code, "<repl>"));
      return false;
    }
    console.error("internal error:", e);
    return false;
  }
}

export async function startRepl(opts: CliOptions = defaultCliOptions()): Promise<number> {
  let mcpServers: Record<string, McpServerConfig>;
  try {
    mcpServers = loadMcpServers(opts);
  } catch (e) {
    if (e instanceof FlagError) {
      console.error(`error: ${e.message}`);
      return 2;
    }
    throw e;
  }
  const terminal = Boolean(process.stdin.isTTY);
  let session = createSession(opts, mcpServers);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal,
  });

  if (terminal) {
    console.log(`tsumu ${VERSION} — AI-native scripting language (prototype). Type :help for REPL commands.`);
  }

  const prompt = terminal ? "tsumu> " : "";
  const cont = terminal ? "  ...> " : "";
  let buffer = "";

  const showPrompt = () => {
    if (terminal) {
      rl.setPrompt(buffer.trim() === "" ? prompt : cont);
      rl.prompt();
    }
  };

  rl.on("SIGINT", () => {
    if (!terminal) return;
    buffer = "";
    process.stdout.write("\n(input cleared — type :quit or press Ctrl+D to exit)\n");
    showPrompt();
  });

  showPrompt();

  for await (const rawLine of rl) {
    const line = rawLine;

    if (buffer === "") {
      const t = line.trim();
      if (t === "") {
        showPrompt();
        continue;
      }
      if (t.startsWith(":")) {
        const parts = t.split(/\s+/);
        const cmd = parts[0];
        const arg = parts[1];
        if (cmd === ":quit" || cmd === ":exit" || cmd === ":q") {
          rl.close();
          break;
        }
        if (cmd === ":help") {
          console.log(REPL_HELP);
          showPrompt();
          continue;
        }
        if (cmd === ":reset") {
          session.interp.dispose();
          session = createSession(opts, mcpServers);
          console.log("(environment reset)");
          showPrompt();
          continue;
        }
        if (cmd === ":approve") {
          if (!arg) {
            console.error("usage: :approve <tool name|all>");
          } else if (arg === "all") {
            session.policy.approve = true;
            console.log("(all tools approved for this session)");
          } else if (session.policy.approve === true) {
            console.log("(all tools are already approved)");
          } else {
            const current = Array.isArray(session.policy.approve) ? session.policy.approve : [];
            if (!current.includes(arg)) session.policy.approve = [...current, arg];
            console.log(`(tool '${arg}' approved for this session)`);
          }
          showPrompt();
          continue;
        }
        if (cmd === ":revoke") {
          if (!arg || arg === "all") {
            session.policy.approve = false;
            console.log("(tool approvals cleared)");
          } else if (session.policy.approve === true) {
            console.log("(all tools are approved; use :revoke all first)");
          } else {
            const current = Array.isArray(session.policy.approve) ? session.policy.approve : [];
            session.policy.approve = current.filter((n) => n !== arg);
            console.log(`(tool '${arg}' is no longer approved)`);
          }
          showPrompt();
          continue;
        }
        console.error(`Unknown REPL command '${cmd}'. Type :help for commands.`);
        showPrompt();
        continue;
      }
    }

    // An empty line while a multi-line buffer is pending forces evaluation.
    if (buffer !== "" && line.trim() === "") {
      await evaluate(session.interp, buffer, false);
      buffer = "";
      showPrompt();
      continue;
    }

    const code = buffer + line + "\n";
    const incomplete = await evaluate(session.interp, code, true);
    buffer = incomplete ? code : "";
    showPrompt();
  }

  session.interp.dispose();
  if (terminal) console.log("");
  return 0;
}
