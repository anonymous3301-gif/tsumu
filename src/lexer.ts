// Lexer for Tsumu. Produces a flat token array; newlines are significant tokens.

import { LumiSyntaxError } from "./errors.ts";
import type { Pos } from "./errors.ts";

export type TokenKind =
  | "number"
  | "string"
  | "ident"
  | "punc"
  | "op"
  | "newline"
  | "eof"
  | "str_start"
  | "str_text"
  | "str_end"
  | "interp_start"
  | "interp_end";

export interface Token {
  kind: TokenKind;
  value: string;
  pos: Pos;
}

interface StringFrame {
  quote: string;
  triple: boolean;
  inString: boolean;
  depth: number;
  openedAt: Pos;
  justOpened: boolean;
}

const ID_START = /[\p{L}_]/u;
const ID_CONT = /[\p{L}\p{N}_]/u;

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}
function isHexDigit(ch: string): boolean {
  return /^[0-9a-fA-F]$/.test(ch);
}
function isIdentStart(ch: string): boolean {
  return ch !== "" && ID_START.test(ch);
}
function isIdentCont(ch: string): boolean {
  return ch !== "" && ID_CONT.test(ch);
}

const TWO_CHAR_OPS = new Set([
  "|>", "??", "=>", "==", "!=", "<=", ">=", "&&", "||", "**",
  "+=", "-=", "*=", "/=", "%=",
]);
const SINGLE_OPS = new Set(["+", "-", "*", "/", "%", "=", "<", ">", "!"]);
const PUNCT = new Set(["(", ")", "[", "]", "{", "}", ",", ";", ":", "."]);

export class Lexer {
  src: string;
  i: number;
  line: number;
  col: number;
  lastWasCR: boolean;
  tokens: Token[];
  stack: StringFrame[];

  constructor(src: string) {
    this.src = src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
    this.i = 0;
    this.line = 1;
    this.col = 1;
    this.lastWasCR = false;
    this.tokens = [];
    this.stack = [];
  }

  pos(): Pos {
    return { line: this.line, col: this.col, offset: this.i };
  }

  eof(): boolean {
    return this.i >= this.src.length;
  }

  peek(offset = 0): string {
    return this.src[this.i + offset] ?? "";
  }

  advance(): string {
    const ch = this.src[this.i++];
    if (ch === "\r") {
      this.line++;
      this.col = 1;
      this.lastWasCR = true;
    } else if (ch === "\n") {
      if (!this.lastWasCR) {
        this.line++;
        this.col = 1;
      }
      this.lastWasCR = false;
    } else {
      this.col++;
      this.lastWasCR = false;
    }
    return ch;
  }

  consumeNewline(): void {
    if (this.peek() === "\r") {
      this.advance();
      if (this.peek() === "\n") this.advance();
    } else {
      this.advance();
    }
  }

  tokenize(): Token[] {
    while (true) {
      const frame = this.stack.length > 0 ? this.stack[this.stack.length - 1] : null;
      if (frame && frame.inString) {
        this.scanStringPart(frame);
      } else if (this.scanToken(frame)) {
        break;
      }
    }
    return this.tokens;
  }

  /** Scan one token (or push a string frame). Returns true at EOF. */
  scanToken(frame: StringFrame | null): boolean {
    if (this.eof()) {
      if (frame) {
        throw new LumiSyntaxError(
          "Unterminated string interpolation: missing '}'",
          frame.openedAt,
          "Balance the braces inside {...}, or escape a literal brace as '\\{'.",
          true,
        );
      }
      this.tokens.push({ kind: "eof", value: "", pos: this.pos() });
      return true;
    }

    const ch = this.peek();

    // Horizontal whitespace
    if (ch === " " || ch === "\t" || ch === "\v" || ch === "\f") {
      this.advance();
      return false;
    }

    // Newline
    if (ch === "\r" || ch === "\n") {
      const p = this.pos();
      this.consumeNewline();
      this.tokens.push({ kind: "newline", value: "\n", pos: p });
      return false;
    }

    // Comments
    if (ch === "#" || (ch === "/" && this.peek(1) === "/")) {
      while (!this.eof() && this.peek() !== "\n" && this.peek() !== "\r") this.advance();
      return false;
    }
    if (ch === "/" && this.peek(1) === "*") {
      const start = this.pos();
      this.advance();
      this.advance();
      let sawNewline = false;
      let closed = false;
      while (!this.eof()) {
        if (this.peek() === "*" && this.peek(1) === "/") {
          this.advance();
          this.advance();
          closed = true;
          break;
        }
        if (this.peek() === "\n" || this.peek() === "\r") {
          sawNewline = true;
          this.consumeNewline();
        } else {
          this.advance();
        }
      }
      if (!closed) {
        throw new LumiSyntaxError("Unterminated block comment (missing '*/')", start, null, true);
      }
      if (sawNewline) this.tokens.push({ kind: "newline", value: "\n", pos: start });
      return false;
    }

    // Braces (interpolation-aware)
    if (ch === "{") {
      const p = this.pos();
      this.advance();
      if (frame) frame.depth++;
      this.tokens.push({ kind: "punc", value: "{", pos: p });
      return false;
    }
    if (ch === "}") {
      const p = this.pos();
      this.advance();
      if (frame && frame.depth === 0) {
        frame.inString = true;
        this.tokens.push({ kind: "interp_end", value: "}", pos: p });
      } else {
        if (frame) frame.depth--;
        this.tokens.push({ kind: "punc", value: "}", pos: p });
      }
      return false;
    }

    // Strings
    if (ch === '"') {
      const p = this.pos();
      const triple = this.peek(1) === '"' && this.peek(2) === '"';
      this.advance();
      if (triple) {
        this.advance();
        this.advance();
      }
      this.stack.push({
        quote: '"',
        triple,
        inString: true,
        depth: 0,
        openedAt: p,
        justOpened: true,
      });
      this.tokens.push({ kind: "str_start", value: triple ? '"""' : '"', pos: p });
      return false;
    }
    if (ch === "'") {
      this.scanSingleQuoted();
      return false;
    }

    // Numbers
    if (isDigit(ch)) {
      this.scanNumber();
      return false;
    }

    // Identifiers / keywords (keywords are contextual: they stay "ident" tokens)
    if (isIdentStart(ch)) {
      const p = this.pos();
      let text = "";
      while (!this.eof() && isIdentCont(this.peek())) text += this.advance();
      this.tokens.push({ kind: "ident", value: text, pos: p });
      return false;
    }

    // Operators / punctuation
    const p = this.pos();
    const two = ch + this.peek(1);
    if (TWO_CHAR_OPS.has(two)) {
      this.advance();
      this.advance();
      this.tokens.push({ kind: "op", value: two, pos: p });
      return false;
    }
    if (SINGLE_OPS.has(ch)) {
      this.advance();
      this.tokens.push({ kind: "op", value: ch, pos: p });
      return false;
    }
    if (PUNCT.has(ch)) {
      this.advance();
      this.tokens.push({ kind: "punc", value: ch, pos: p });
      return false;
    }

    if (ch === "&") {
      throw new LumiSyntaxError("Unexpected character '&'", p, "Use '&&' or 'and' for logical AND.");
    }
    if (ch === "|") {
      throw new LumiSyntaxError("Unexpected character '|'", p, "Use '||' or 'or' for logical OR, or '|>' for a pipeline.");
    }
    if (ch === "?") {
      throw new LumiSyntaxError("Unexpected character '?'", p, "Use '??' for the null-coalescing operator.");
    }
    if (ch === "\\") {
      throw new LumiSyntaxError("Unexpected character '\\'", p, "Backslash escapes are only valid inside strings.");
    }
    throw new LumiSyntaxError(`Unexpected character '${ch}'`, p);
  }

  scanNumber(): void {
    const start = this.pos();
    let raw = "";

    if (this.peek() === "0" && (this.peek(1) === "x" || this.peek(1) === "X")) {
      raw += this.advance();
      raw += this.advance();
      let digits = 0;
      while (!this.eof() && (isHexDigit(this.peek()) || this.peek() === "_")) {
        const c = this.advance();
        if (c !== "_") digits++;
        raw += c;
      }
      if (digits === 0) {
        throw new LumiSyntaxError("Invalid hexadecimal number literal: expected digits after '0x'", start);
      }
    } else {
      while (!this.eof() && (isDigit(this.peek()) || this.peek() === "_")) raw += this.advance();
      if (this.peek() === "." && isDigit(this.peek(1))) {
        raw += this.advance();
        while (!this.eof() && (isDigit(this.peek()) || this.peek() === "_")) raw += this.advance();
      }
      if (
        (this.peek() === "e" || this.peek() === "E") &&
        (isDigit(this.peek(1)) || ((this.peek(1) === "+" || this.peek(1) === "-") && isDigit(this.peek(2))))
      ) {
        raw += this.advance();
        if (this.peek() === "+" || this.peek() === "-") raw += this.advance();
        let expDigits = 0;
        while (!this.eof() && (isDigit(this.peek()) || this.peek() === "_")) {
          const c = this.advance();
          if (c !== "_") expDigits++;
          raw += c;
        }
        if (expDigits === 0) {
          throw new LumiSyntaxError("Invalid number literal: missing exponent digits", start);
        }
      }
    }

    if (isIdentStart(this.peek())) {
      let bad = raw;
      while (!this.eof() && isIdentCont(this.peek())) bad += this.advance();
      throw new LumiSyntaxError(`Invalid number literal '${bad}'`, start, "Numbers cannot be directly followed by letters.");
    }

    const clean = raw.replace(/_/g, "");
    const value = Number(clean);
    if (!Number.isFinite(value)) {
      throw new LumiSyntaxError(`Number literal '${raw}' is too large`, start);
    }
    this.tokens.push({ kind: "number", value: clean, pos: start });
  }

  scanSingleQuoted(): void {
    const start = this.pos();
    this.advance(); // opening '
    let out = "";
    while (true) {
      if (this.eof()) {
        throw new LumiSyntaxError("Unterminated string literal (missing closing \"'\")", start, null, true);
      }
      const ch = this.peek();
      if (ch === "'") {
        this.advance();
        break;
      }
      if (ch === "\n" || ch === "\r") {
        throw new LumiSyntaxError(
          "Unterminated string literal (newline inside a single-line string)",
          start,
          'Use """ ... """ for multi-line strings, or write \\n for a newline.',
        );
      }
      if (ch === "\\") {
        const escPos = this.pos();
        this.advance();
        out += this.decodeEscape(escPos);
        continue;
      }
      out += this.advance();
    }
    this.tokens.push({ kind: "string", value: out, pos: start });
  }

  /** Decode an escape sequence. The backslash has already been consumed. */
  decodeEscape(escPos: Pos): string {
    if (this.eof()) {
      throw new LumiSyntaxError("Unterminated escape sequence", escPos, null, true);
    }
    const e = this.advance();
    switch (e) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "0":
        return "\0";
      case "\\":
        return "\\";
      case '"':
        return '"';
      case "'":
        return "'";
      case "{":
        return "{";
      case "}":
        return "}";
      case "u":
        return this.readUnicodeEscape(escPos);
      default:
        throw new LumiSyntaxError(
          `Unknown escape sequence '\\${e}'`,
          escPos,
          "Supported escapes: \\n \\t \\r \\\\ \\\" \\' \\{ \\} \\uXXXX.",
        );
    }
  }

  readUnicodeEscape(escPos: Pos): string {
    let hex = "";
    if (this.peek() === "{") {
      this.advance();
      while (!this.eof() && this.peek() !== "}") {
        const c = this.peek();
        if (!isHexDigit(c)) {
          throw new LumiSyntaxError(
            `Invalid Unicode escape: unexpected character '${c}'`,
            escPos,
            "Use hex digits only, e.g. \\u{1F600}.",
          );
        }
        hex += this.advance();
      }
      if (this.eof()) {
        throw new LumiSyntaxError("Unterminated Unicode escape (missing '}')", escPos, null, true);
      }
      this.advance(); // }
    } else {
      for (let k = 0; k < 4; k++) {
        if (this.eof()) {
          throw new LumiSyntaxError(
            "Incomplete Unicode escape: expected 4 hex digits after \\u",
            escPos,
            null,
            true,
          );
        }
        const c = this.advance();
        if (!isHexDigit(c)) {
          throw new LumiSyntaxError(`Invalid Unicode escape: expected a hex digit, got '${c}'`, escPos);
        }
        hex += c;
      }
    }
    if (hex.length === 0) {
      throw new LumiSyntaxError("Empty Unicode escape", escPos, "Use \\u{1F600} or \\u0041.");
    }
    const cp = parseInt(hex, 16);
    if (!Number.isFinite(cp) || cp > 0x10ffff) {
      throw new LumiSyntaxError(`Invalid Unicode code point U+${hex}`, escPos);
    }
    return String.fromCodePoint(cp);
  }

  /** Scan the text portion of an interpolated string frame. */
  scanStringPart(frame: StringFrame): void {
    const isTriple = frame.triple;
    const chunk: string[] = [];
    let pendingPos: Pos | null = null;

    const flush = () => {
      if (chunk.length > 0) {
        this.tokens.push({ kind: "str_text", value: chunk.join(""), pos: pendingPos! });
        chunk.length = 0;
        pendingPos = null;
      }
    };

    while (true) {
      if (this.eof()) {
        throw new LumiSyntaxError(
          isTriple ? "Unterminated multi-line string (missing closing '\"\"\"')" : "Unterminated string literal (missing closing '\"')",
          frame.openedAt,
          isTriple ? null : 'Use """ ... """ for strings that span multiple lines.',
          true,
        );
      }

      const p = this.pos();
      const ch = this.peek();

      // Strip a single newline right after the opening """.
      if (frame.justOpened) {
        frame.justOpened = false;
        if (isTriple && (ch === "\n" || ch === "\r")) {
          this.consumeNewline();
          continue;
        }
      }

      if (ch === '"') {
        if (isTriple) {
          if (this.peek(1) === '"' && this.peek(2) === '"') {
            flush();
            this.advance();
            this.advance();
            this.advance();
            this.stack.pop();
            this.tokens.push({ kind: "str_end", value: '"""', pos: p });
            return;
          }
          this.advance();
          if (pendingPos === null) pendingPos = p;
          chunk.push('"');
          continue;
        }
        flush();
        this.advance();
        this.stack.pop();
        this.tokens.push({ kind: "str_end", value: '"', pos: p });
        return;
      }

      if (ch === "{") {
        flush();
        this.advance();
        frame.inString = false;
        frame.depth = 0;
        this.tokens.push({ kind: "interp_start", value: "{", pos: p });
        return;
      }

      if (ch === "\\") {
        this.advance();
        const decoded = this.decodeEscape(p);
        if (pendingPos === null) pendingPos = p;
        chunk.push(decoded);
        continue;
      }

      if (!isTriple && (ch === "\n" || ch === "\r")) {
        throw new LumiSyntaxError(
          "Unterminated string literal (newline inside a single-line string)",
          frame.openedAt,
          'Use """ ... """ for multi-line strings, or write \\n for a newline.',
        );
      }

      this.advance();
      if (pendingPos === null) pendingPos = p;
      chunk.push(ch);
    }
  }
}

export function tokenize(source: string): Token[] {
  return new Lexer(source).tokenize();
}
