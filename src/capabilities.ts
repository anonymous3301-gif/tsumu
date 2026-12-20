// Capability-based sandbox for Tsumu.
//
// Default policy: DENY ALL. The host operator grants capabilities explicitly
// (CLI flags --allow-read / --allow-write / --allow-net / --allow-env, or the
// Interpreter `caps` option when embedding Tsumu).

import * as fs from "node:fs";
import * as path from "node:path";

export interface CapabilityPolicy {
  /** true = any path; string[] = allowed files or directory prefixes; false = none */
  read: boolean | string[];
  write: boolean | string[];
  /** true = any host; string[] = allowed hosts / host:port / *.suffix / URLs (host part is used) */
  net: boolean | string[];
  /** true = any variable; string[] = exact variable names */
  env: boolean | string[];
}

/** Export helpers so the module loader can apply the same path rules as capabilities. */
export function canonicalizePath(p: string, baseDir: string = process.cwd()): string {
  return canonicalPath(p, baseDir);
}

export function isWithinPath(target: string, base: string): boolean {
  return isWithin(target, base);
}

export interface CapabilityDenial {
  message: string;
  hint: string;
}

export function makePolicy(partial: Partial<CapabilityPolicy> = {}): CapabilityPolicy {
  return {
    read: partial.read ?? false,
    write: partial.write ?? false,
    net: partial.net ?? false,
    env: partial.env ?? false,
  };
}

function isWithin(target: string, base: string): boolean {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const t = caseInsensitive ? target.toLowerCase() : target;
  const b = caseInsensitive ? base.toLowerCase() : base;
  if (t === b) return true;
  const rel = path.relative(b, t);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Canonicalize a path: make it absolute, then resolve symlinks for the existing prefix. */
function canonicalPath(p: string, baseDir: string): string {
  const absolute = path.resolve(baseDir, p);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    // Walk up to the nearest existing ancestor, resolve that, then append the rest.
    const parts: string[] = [];
    let cur = absolute;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return absolute;
      parts.unshift(path.basename(cur));
      try {
        const real = fs.realpathSync.native(parent);
        return path.join(real, ...parts);
      } catch {
        cur = parent;
      }
    }
  }
}

interface HostRule {
  host: string;
  port: string | null;
  wildcard: boolean;
}

function parseHostRule(rawEntry: string): HostRule | null {
  let entry = rawEntry.trim().toLowerCase();
  if (entry === "") return null;
  // Accept full URLs for convenience: use only the host[:port] part.
  entry = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  const slash = entry.indexOf("/");
  if (slash >= 0) entry = entry.slice(0, slash);

  let host: string;
  let port: string | null = null;
  if (entry.startsWith("[")) {
    const close = entry.indexOf("]");
    if (close < 0) return null;
    host = entry.slice(0, close + 1);
    const rest = entry.slice(close + 1);
    if (rest.startsWith(":")) port = rest.slice(1);
  } else {
    const first = entry.indexOf(":");
    const last = entry.lastIndexOf(":");
    if (first > 0 && first === last) {
      host = entry.slice(0, last);
      port = entry.slice(last + 1);
    } else {
      host = entry;
    }
  }
  let wildcard = false;
  if (host.startsWith("*.")) {
    wildcard = true;
    host = host.slice(2);
  }
  if (host === "") return null;
  return { host, port, wildcard };
}

function defaultPort(protocol: string): string {
  if (protocol === "https:") return "443";
  if (protocol === "http:") return "80";
  if (protocol === "ws:") return "80";
  if (protocol === "wss:") return "443";
  return "";
}

export class Capabilities {
  policy: CapabilityPolicy;
  cwd: string;

  constructor(policy: Partial<CapabilityPolicy> = {}, cwd: string = process.cwd()) {
    this.policy = makePolicy(policy);
    this.cwd = cwd;
  }

  checkRead(rawPath: string): CapabilityDenial | null {
    return this.checkPath("read", rawPath);
  }

  checkWrite(rawPath: string): CapabilityDenial | null {
    return this.checkPath("write", rawPath);
  }

  checkEnv(name: string): CapabilityDenial | null {
    const rule = this.policy.env;
    if (rule === true) return null;
    if (Array.isArray(rule) && rule.includes(name)) return null;
    return {
      message: `Permission denied: reading environment variable '${name}' is not allowed.`,
      hint: `Grant it with --allow-env=${name} (or --allow-env for all variables).`,
    };
  }

  checkNet(rawUrl: string): CapabilityDenial | null {
    const rule = this.policy.net;
    if (rule === true) return null;

    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      // Let fetch() produce its own invalid-URL error.
      return null;
    }
    const host = url.hostname.toLowerCase();
    const port = url.port !== "" ? url.port : defaultPort(url.protocol);
    const hostWithPort = port !== "" ? `${host}:${port}` : host;

    if (Array.isArray(rule)) {
      for (const rawEntry of rule) {
        const entry = parseHostRule(rawEntry);
        if (!entry) continue;
        const portOk = entry.port === null || entry.port === port;
        if (!portOk) continue;
        if (entry.wildcard) {
          if (host.endsWith("." + entry.host) && host.length > entry.host.length + 1) return null;
        } else if (host === entry.host) {
          return null;
        }
      }
    }

    const allowValue = port !== "" ? hostWithPort : host;
    return {
      message: `Permission denied: network access to '${hostWithPort}' is not allowed.`,
      hint: `Grant it with --allow-net=${allowValue} (or --allow-net for any host). Redirects are checked individually.`,
    };
  }

  private checkPath(kind: "read" | "write", rawPath: string): CapabilityDenial | null {
    const rule = this.policy[kind];
    if (rule === true) return null;

    let allowed = false;
    let resolved = "";
    if (Array.isArray(rule) && rule.length > 0) {
      resolved = canonicalPath(rawPath, this.cwd);
      for (const entry of rule) {
        if (typeof entry !== "string" || entry === "") continue;
        const base = canonicalPath(entry, this.cwd);
        if (isWithin(resolved, base)) {
          allowed = true;
          break;
        }
      }
    }
    if (allowed) return null;

    const flag = kind === "read" ? "--allow-read" : "--allow-write";
    const example = resolved !== "" ? resolved : path.resolve(this.cwd, rawPath);
    return {
      message: `Permission denied: ${kind === "read" ? "reading" : "writing"} '${rawPath}' is not allowed.`,
      hint: `Grant it with ${flag}=<path> (or ${flag} for any path). Example: ${flag}=${example}`,
    };
  }
}
