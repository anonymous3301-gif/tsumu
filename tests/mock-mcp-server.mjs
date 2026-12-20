// Mock MCP stdio server for deterministic tests (newline-delimited JSON-RPC 2.0).
// Not part of Tsumu itself. See tests/run.ts.

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line !== "") {
      try {
        handle(JSON.parse(line));
      } catch {
        // ignore malformed input in the mock
      }
    }
  }
});

let nextServerRequestId = 1000;
const pendingClientRequests = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function sendRequest(method, params) {
  return new Promise((resolve) => {
    const id = nextServerRequestId++;
    pendingClientRequests.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

const TOOLS = [
  {
    name: "add",
    description: "Add two numbers.",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
  {
    name: "echo",
    description: "Echo a message.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    },
  },
  {
    name: "fail",
    description: "Returns an MCP tool error result.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "slow",
    description: "Waits 1.5 seconds before answering.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "crash",
    description: "Writes to stderr and exits the process.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_env",
    description: "Reads an environment variable of the server process.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "pid",
    description: "Returns the server process id.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "big",
    description: "Returns a 300,000 character text result.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ping_client",
    description: "Sends a server-initiated request to the client before answering.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "nested",
    description: "Has a nested object input schema.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "object",
          properties: { limit: { type: "integer", minimum: 1 } },
          required: ["limit"],
        },
      },
      required: ["filter"],
    },
  },
  {
    name: "huge",
    description: "Writes more than 8 MiB to stdout without a newline.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "noise",
    description: "Writes non-JSON noise to stdout before answering.",
    inputSchema: { type: "object", properties: {} },
  },
];

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

async function handle(msg) {
  if (msg === null || typeof msg !== "object") return;

  // Response to a server-initiated request (e.g. sampling/createMessage).
  if (msg.method === undefined && typeof msg.id === "number" && pendingClientRequests.has(msg.id)) {
    const resolve = pendingClientRequests.get(msg.id);
    pendingClientRequests.delete(msg.id);
    resolve(msg);
    return;
  }

  if (msg.method === "notifications/initialized") return;

  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: msg.params && msg.params.protocolVersion ? msg.params.protocolVersion : "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "mock-mcp-server", version: "1.0.0" },
    });
    return;
  }

  if (msg.method === "tools/list") {
    const cursor = msg.params && msg.params.cursor;
    if (!cursor) {
      reply(msg.id, { tools: TOOLS.slice(0, 5), nextCursor: "page-2" });
    } else {
      reply(msg.id, { tools: TOOLS.slice(5) });
    }
    return;
  }

  if (msg.method === "tools/call") {
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    try {
      const result = await callTool(name, args);
      if (result !== undefined) reply(msg.id, result);
    } catch (e) {
      replyError(msg.id, -32603, e instanceof Error ? e.message : String(e));
    }
    return;
  }

  if (typeof msg.id !== "undefined") {
    replyError(msg.id, -32601, "Method not found: " + String(msg.method));
  }
}

async function callTool(name, args) {
  switch (name) {
    case "add":
      return textResult(String(args.a + args.b));
    case "echo":
      return textResult("echo:" + String(args.message));
    case "fail":
      return textResult("tool failed deliberately", true);
    case "slow":
      await new Promise((r) => setTimeout(r, 1500));
      return textResult("slow-done");
    case "crash":
      process.stderr.write("boom from stderr\n");
      setTimeout(() => process.exit(3), 10);
      return undefined; // no response; the process exits
    case "get_env":
      return textResult(process.env[args.name] === undefined ? "MISSING" : String(process.env[args.name]));
    case "pid":
      return textResult(String(process.pid));
    case "big":
      return textResult("x".repeat(300_000));
    case "ping_client": {
      const resp = await sendRequest("sampling/createMessage", {});
      const code = resp.error && typeof resp.error.code === "number" ? resp.error.code : "none";
      return textResult("client_error:" + code);
    }
    case "nested":
      return textResult("nested:" + JSON.stringify(args.filter));
    case "huge":
      process.stdout.write("x".repeat(9 * 1024 * 1024)); // no newline
      return undefined;
    case "noise":
      process.stdout.write("this is not json noise\n");
      return textResult("noise-ok");
    default:
      return { content: [{ type: "text", text: "Unknown tool: " + name }], isError: true };
  }
}
