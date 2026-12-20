// Command-line interface for tsumu.

import * as readline from "node:readline";
import { readFileSync } from "node:fs";
import { Interpreter } from "./interpreter.ts";
import {
  LumiRuntimeError,
  LumiSyntaxError,
  formatRuntimeError,
  formatSyntaxError,
} from "./errors.ts";
import { startRepl } from "./repl.ts";
import { VERSION } from "./version.ts";
import {
  FlagError,
  baseToolPolicy,
  capabilityPolicyFromOptions,
  defaultCliOptions,
  loadMcpServers,
  parseLeadingFlags,
} from "./cli-options.ts";
import type { CliOptions } from "./cli-options.ts";
import type { McpServerConfig } from "./mcp.ts";
import { toRepr } from "./values.ts";
import type { ToolApprovalRequest } from "./values.ts";

const HELP = `tsumu ${VERSION} — an AI-native scripting language (prototype)

Usage:
  tsumu [options] <file.tsumu> [args...]     Run a script
  tsumu [options] run <file> [args...]       Run a script
  tsumu [options] eval "<code>"              Evaluate code and exit
  tsumu [options] repl                       Start the interactive REPL
  tsumu --help | --version                   Show help / version
  tsumu [options]                            Start the REPL (or run piped stdin)

Security options (default: DENY everything):
  --allow-read[=paths]      Allow file.read / file.exists (comma-separated paths)
  --allow-write[=paths]     Allow file.write (comma-separated paths)
  --allow-net[=hosts]       Allow http / AI network access (host, host:port, *.domain)
  --allow-env[=names]       Allow env() reads (comma-separated variable names)
  --allow-all               Grant all four capabilities above

  --approve-tools[=names]   Auto-approve agent tool calls (all, or named tools)
  --ask-tools[=names]       Always ask before running tools (overrides auto_tools)
  --deny-tools[=names]      Never run tools (takes precedence over everything)
  --trace-tools             Print every tool authorization decision to stderr

  Without '=value', a flag grants everything in its category.
  In an interactive run, tool calls that are not auto-approved prompt [y/N].

MCP (Model Context Protocol) options:
  --mcp=<config.json>       Allow the stdio MCP servers defined in the JSON file (repeatable).
                            Servers are spawned lazily only when a script calls mcp.connect(name).
                            Every MCP tool call requires approval: use --approve-tools=mcp:<server>/<tool>
                            (or approve interactively). MCP servers are outside the Tsumu sandbox.

Examples:
  tsumu --allow-net=api.openai.com run examples/agent.tsumu
  tsumu --allow-net=localhost:11434 run examples/agent.tsumu
  tsumu --allow-read=./data --allow-write=./out script.tsumu
  tsumu --mcp=mcp.json --approve-tools=mcp:math/add run examples/mcp_agent.tsumu
  tsumu --allow-read --trace-tools run my_agent.tsumu

Environment variables for AI features (ai.ask / ai.chat / agent):
  TSUMU_BASE_URL   OpenAI-compatible base URL. Default: OpenAI if an API key is
                   set, otherwise http://localhost:11434/v1 (Ollama)
  TSUMU_API_KEY    API key (fallback: OPENAI_API_KEY)
  TSUMU_MODEL      Model name (default: gpt-4o-mini, or llama3.2 when local)

Docs: README.md, docs/LANGUAGE.md, docs/SECURITY.md
`;

async function promptToolApproval(req: ToolApprovalRequest): Promise<boolean> {
  const summary = req.args.map((a) => toRepr(a)).join(", ");
  const desc = req.description ? `\n  ${req.description}` : "";
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(
        `\n[approval] Agent wants to call tool '${req.name}' with arguments: ${summary}${desc}\nAllow? [y/N] `,
        resolve,
      );
    });
    const t = answer.trim().toLowerCase();
    return t === "y" || t === "yes";
  } finally {
    rl.close();
  }
}

function makeInterpreter(
  opts: CliOptions,
  argv: string[],
  mcpServers: Record<string, McpServerConfig>,
): Interpreter {
  const toolPolicy = baseToolPolicy(opts);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (interactive) {
    toolPolicy.approver = promptToolApproval;
  }
  return new Interpreter({
    argv,
    caps: capabilityPolicyFromOptions(opts),
    toolPolicy,
    mcpServers,
  });
}

async function readAllStdin(): Promise<string> {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    data += chunk as string;
  }
  return data;
}

async function runSource(
  source: string,
  filename: string,
  args: string[],
  opts: CliOptions,
): Promise<number> {
  let mcpServers: Record<string, McpServerConfig>;
  try {
    mcpServers = loadMcpServers(opts);
  } catch (e) {
    return reportFlagError(e);
  }
  const interp = makeInterpreter(opts, args, mcpServers);
  try {
    await interp.run(source, filename);
    return 0;
  } catch (e) {
    if (e instanceof LumiSyntaxError) {
      console.error(formatSyntaxError(e, source, filename));
      return 1;
    }
    if (e instanceof LumiRuntimeError) {
      console.error(formatRuntimeError(e, source, filename));
      return 1;
    }
    console.error("internal error: " + (e instanceof Error ? (e.stack ?? e.message) : String(e)));
    return 1;
  } finally {
    interp.dispose();
  }
}

async function runFile(file: string, args: string[], opts: CliOptions): Promise<number> {
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch (e) {
    console.error(`error: cannot read file '${file}': ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  return await runSource(source, file, args, opts);
}

function reportFlagError(e: unknown): number {
  if (e instanceof FlagError) {
    console.error(`error: ${e.message}`);
    return 2;
  }
  throw e;
}

export async function main(argv: string[]): Promise<number> {
  const opts = defaultCliOptions();
  let rest: string[];
  try {
    rest = parseLeadingFlags(argv, opts);
  } catch (e) {
    return reportFlagError(e);
  }

  if (rest.length === 0) {
    if (!process.stdin.isTTY) {
      const source = await readAllStdin();
      return await runSource(source, "<stdin>", [], opts);
    }
    return await startRepl(opts);
  }

  const first = rest[0];
  if (first === "-h" || first === "--help" || first === "help") {
    console.log(HELP);
    return 0;
  }
  if (first === "-v" || first === "--version" || first === "version") {
    console.log(`tsumu ${VERSION}`);
    return 0;
  }
  if (first === "repl") {
    return await startRepl(opts);
  }
  if (first === "run") {
    let runArgs: string[];
    try {
      runArgs = parseLeadingFlags(rest.slice(1), opts);
    } catch (e) {
      return reportFlagError(e);
    }
    if (runArgs.length === 0) {
      console.error("error: 'tsumu run' needs a file path.\n");
      console.error(HELP);
      return 2;
    }
    return await runFile(runArgs[0], runArgs.slice(1), opts);
  }
  if (first === "eval" || first === "-e") {
    if (rest.length < 2) {
      console.error('error: \'tsumu eval\' needs code, e.g. tsumu eval "print(1 + 2)"');
      return 2;
    }
    return await runSource(rest.slice(1).join(" "), "<eval>", [], opts);
  }
  if (first.startsWith("-")) {
    console.error(`error: unknown option '${first}'\n`);
    console.error(HELP);
    return 2;
  }
  return await runFile(first, rest.slice(1), opts);
}
