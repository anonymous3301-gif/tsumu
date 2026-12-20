// Source positions and human-friendly diagnostics for Tsumu.

export interface Pos {
  line: number; // 1-based
  col: number; // 1-based, in code units
  offset: number; // 0-based index into source
}

/** Filename + source text of the module where an error occurred. */
export interface ModuleInfo {
  filename: string;
  source: string;
}

/** One link in the import chain: `filename` imported `specifier` at `pos`. */
export interface ImportTraceEntry {
  filename: string;
  source: string;
  pos: Pos;
  specifier: string;
}

export class LumiSyntaxError extends Error {
  pos: Pos;
  hint: string | null;
  atEof: boolean;
  moduleInfo: ModuleInfo | null;
  importTrace: ImportTraceEntry[];

  constructor(message: string, pos: Pos, hint: string | null = null, atEof = false) {
    super(message);
    this.name = "TsumuSyntaxError";
    this.pos = pos;
    this.hint = hint;
    this.atEof = atEof;
    this.moduleInfo = null;
    this.importTrace = [];
  }
}

export interface Frame {
  name: string;
  pos: Pos; // call site
  filename?: string; // module containing the call site (undefined = the reported file)
}

export class LumiRuntimeError extends Error {
  pos: Pos;
  hint: string | null;
  frames: Frame[];
  moduleInfo: ModuleInfo | null;
  importTrace: ImportTraceEntry[];

  constructor(message: string, pos: Pos, frames: Frame[] = [], hint: string | null = null) {
    super(message);
    this.name = "TsumuRuntimeError";
    this.pos = pos;
    this.frames = frames;
    this.hint = hint;
    this.moduleInfo = null;
    this.importTrace = [];
  }
}

/** Render a Rust-style code frame pointing at pos. */
export function codeFrame(source: string, pos: Pos): string {
  const lines = source.split(/\r?\n/);
  const idx = Math.max(0, Math.min(lines.length - 1, pos.line - 1));
  const raw = lines[idx] ?? "";
  const display = raw.replace(/\t/g, "  ");
  const lineNo = String(idx + 1);
  const gutter = " ".repeat(lineNo.length);

  // Caret column, accounting for expanded tabs before the position.
  let dispCol = 0;
  const upto = Math.max(0, Math.min(raw.length, pos.col - 1));
  for (let k = 0; k < upto; k++) dispCol += raw[k] === "\t" ? 2 : 1;

  return [
    `  ${gutter} |`,
    `  ${lineNo} | ${display}`,
    `  ${gutter} | ${" ".repeat(dispCol)}^`,
  ].join("\n");
}

function appendImportTrace(out: string[], trace: ImportTraceEntry[]): void {
  if (!trace || trace.length === 0) return;
  out.push("  import chain:");
  // Innermost importer first (closest to the error).
  for (let i = trace.length - 1; i >= 0; i--) {
    const e = trace[i];
    out.push(`    imported from ${e.filename}:${e.pos.line}:${e.pos.col} (${JSON.stringify(e.specifier)})`);
  }
}

export function formatSyntaxError(err: LumiSyntaxError, source: string, filename: string): string {
  const mi = err.moduleInfo;
  const src = mi ? mi.source : source;
  const fname = mi ? mi.filename : filename;
  const { line, col } = err.pos;
  const out = [
    `syntax error: ${err.message}`,
    `  --> ${fname}:${line}:${col}`,
    codeFrame(src, err.pos),
  ];
  if (err.hint) out.push(`  = hint: ${err.hint}`);
  appendImportTrace(out, err.importTrace);
  return out.join("\n");
}

export function formatRuntimeError(err: LumiRuntimeError, source: string, filename: string): string {
  const mi = err.moduleInfo;
  const src = mi ? mi.source : source;
  const fname = mi ? mi.filename : filename;
  const { line, col } = err.pos;
  const out = [
    `runtime error: ${err.message}`,
    `  --> ${fname}:${line}:${col}`,
    codeFrame(src, err.pos),
  ];
  if (err.hint) out.push(`  = hint: ${err.hint}`);
  appendImportTrace(out, err.importTrace);
  if (err.frames.length > 0) {
    out.push("  stack trace:");
    for (let i = err.frames.length - 1; i >= 0; i--) {
      const f = err.frames[i];
      out.push(`    at ${f.name} (${f.filename ?? fname}:${f.pos.line}:${f.pos.col})`);
    }
  }
  return out.join("\n");
}
