// Lexical environments (scopes) for Tsumu.

import type { LumiValue } from "./values.ts";

export class Env {
  vars: Map<string, LumiValue>;
  parent: Env | null;

  constructor(parent: Env | null = null) {
    this.vars = new Map();
    this.parent = parent;
  }

  define(name: string, value: LumiValue): void {
    this.vars.set(name, value);
  }

  lookup(name: string): LumiValue | undefined {
    let env: Env | null = this;
    while (env) {
      if (env.vars.has(name)) return env.vars.get(name);
      env = env.parent;
    }
    return undefined;
  }

  /** Assign to the nearest existing binding. Returns false if unbound. */
  assign(name: string, value: LumiValue): boolean {
    let env: Env | null = this;
    while (env) {
      if (env.vars.has(name)) {
        env.vars.set(name, value);
        return true;
      }
      env = env.parent;
    }
    return false;
  }

  /** All visible names, innermost first (for suggestions). */
  names(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    let env: Env | null = this;
    while (env) {
      for (const key of env.vars.keys()) {
        if (!seen.has(key)) {
          seen.add(key);
          out.push(key);
        }
      }
      env = env.parent;
    }
    return out;
  }
}
