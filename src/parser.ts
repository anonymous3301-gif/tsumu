// Recursive-descent + Pratt parser for Tsumu.

import { LumiSyntaxError } from "./errors.ts";
import type { Pos } from "./errors.ts";
import { Lexer } from "./lexer.ts";
import type { Token, TokenKind } from "./lexer.ts";
import type {
  AssignOp,
  Block,
  Expr,
  FnBody,
  ImportItem,
  ImportSpec,
  Param,
  Program,
  Stmt,
} from "./ast.ts";

const TYPE_ALIASES: Record<string, string> = {
  string: "string",
  number: "number",
  bool: "bool",
  boolean: "bool",
  list: "list",
  array: "list",
  map: "map",
  object: "map",
  any: "any",
};

function describeToken(tok: Token): string {
  if (tok.kind === "eof") return "end of input";
  if (tok.kind === "newline") return "newline";
  if (tok.kind === "str_start") return "string literal";
  if (tok.kind === "str_end") return "end of string";
  if (tok.kind === "interp_start") return "'{'";
  if (tok.kind === "interp_end") return "'}'";
  if (tok.kind === "string") return `string ${JSON.stringify(tok.value)}`;
  return `'${tok.value}'`;
}

interface InfixInfo {
  lbp: number;
  rbp: number;
  kind: "assign" | "logical" | "binary" | "pipeline";
  op: string;
}

export class Parser {
  tokens: Token[];
  i: number;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
    this.i = 0;
  }

  // ---------------------------------------------------------------- helpers

  peek(offset = 0): Token {
    const idx = Math.min(this.i + offset, this.tokens.length - 1);
    return this.tokens[idx];
  }

  advance(): Token {
    const tok = this.peek();
    if (this.i < this.tokens.length - 1) this.i++;
    return tok;
  }

  atEnd(): boolean {
    return this.peek().kind === "eof";
  }

  checkKind(kind: TokenKind): boolean {
    return this.peek().kind === kind;
  }

  checkPunc(value: string): boolean {
    const t = this.peek();
    return t.kind === "punc" && t.value === value;
  }

  checkOp(value: string): boolean {
    const t = this.peek();
    return t.kind === "op" && t.value === value;
  }

  checkKw(value: string): boolean {
    const t = this.peek();
    return t.kind === "ident" && t.value === value;
  }

  describe(tok: Token = this.peek()): string {
    return describeToken(tok);
  }

  error(message: string, tok: Token = this.peek(), hint: string | null = null): LumiSyntaxError {
    return new LumiSyntaxError(message, tok.pos, hint, tok.kind === "eof");
  }

  skipNewlines(): void {
    while (this.peek().kind === "newline") this.advance();
  }

  skipStrays(): void {
    while (this.peek().kind === "newline" || this.checkPunc(";")) this.advance();
  }

  expectPunc(value: string, context: string | null = null): Token {
    const t = this.peek();
    if (t.kind === "punc" && t.value === value) return this.advance();
    const msg = `Expected '${value}'${context ? " " + context : ""}, got ${this.describe(t)}.`;
    throw this.error(msg, t);
  }

  expectOp(value: string, context: string | null = null): Token {
    const t = this.peek();
    if (t.kind === "op" && t.value === value) return this.advance();
    const msg = `Expected '${value}'${context ? " " + context : ""}, got ${this.describe(t)}.`;
    throw this.error(msg, t);
  }

  expectIdent(what: string): Token {
    const t = this.peek();
    if (t.kind !== "ident") {
      throw this.error(`Expected ${what}, got ${this.describe(t)}.`, t);
    }
    return this.advance();
  }

  // ------------------------------------------------------------- statements

  parseProgram(): Program {
    const start = this.peek().pos;
    const body: Stmt[] = [];
    this.skipStrays();
    while (!this.atEnd()) {
      body.push(this.parseStmt(true));
      this.endStatement();
      this.skipStrays();
    }
    return { kind: "Program", body, pos: start };
  }

  endStatement(): void {
    let sep = false;
    if (this.checkPunc(";")) {
      this.advance();
      sep = true;
      this.skipNewlines();
    } else if (this.peek().kind === "newline") {
      this.skipNewlines();
      sep = true;
    }
    if (!sep && !this.atEnd() && !this.checkPunc("}")) {
      throw this.error(
        `Expected a newline or ';' after the statement, got ${this.describe(this.peek())}.`,
        this.peek(),
        "Put each statement on its own line.",
      );
    }
  }

  parseBlock(): Block {
    const open = this.expectPunc("{", "to start a block");
    const stmts: Stmt[] = [];
    this.skipStrays();
    while (!this.checkPunc("}")) {
      if (this.atEnd()) {
        throw this.error(
          "Unexpected end of input: missing closing '}' for this block.",
          this.peek(),
          "Add a '}' to close the block.",
        );
      }
      stmts.push(this.parseStmt(false));
      this.endStatement();
      this.skipStrays();
    }
    this.expectPunc("}");
    return { kind: "Block", stmts, pos: open.pos };
  }

  parseStmt(topLevel = false): Stmt {
    const tok = this.peek();
    if (tok.kind === "ident") {
      switch (tok.value) {
        case "import":
          if (!topLevel) {
            throw this.error(
              "'import' is only allowed at the top level of a module.",
              tok,
              "Move the import statement to the top level (not inside a block or function).",
            );
          }
          return this.parseImport();
        case "export":
          if (!topLevel) {
            throw this.error(
              "'export' is only allowed at the top level of a module.",
              tok,
              "Move the export declaration to the top level (not inside a block or function).",
            );
          }
          return this.parseExport();
        case "let":
          return this.parseLet();
        case "fn": {
          const t1 = this.peek(1);
          const t2 = this.peek(2);
          if (t1.kind === "ident" && t2.kind === "punc" && t2.value === "(") {
            return this.parseFnDecl(false);
          }
          break; // anonymous function expression statement
        }
        case "tool":
          return this.parseFnDecl(true);
        case "return":
          return this.parseReturn();
        case "if":
          return this.parseIf();
        case "while":
          return this.parseWhile();
        case "for":
          return this.parseFor();
        case "try":
          return this.parseTry();
        case "throw":
          return this.parseThrow();
        case "break":
          this.advance();
          return { kind: "Break", pos: tok.pos };
        case "continue":
          this.advance();
          return { kind: "Continue", pos: tok.pos };
      }
    }
    const expr = this.parseExpr(0);
    return { kind: "ExprStmt", expr, pos: expr.pos };
  }

  parseImport(): Stmt {
    const kw = this.advance(); // import
    let spec: ImportSpec;
    if (this.checkOp("*")) {
      this.advance();
      const asTok = this.peek();
      if (asTok.kind !== "ident" || asTok.value !== "as") {
        throw this.error(`Expected 'as' after 'import *', got ${this.describe(asTok)}.`, asTok, 'Use: import * as ns from "./module.tsumu"');
      }
      this.advance();
      const aliasTok = this.expectIdent("namespace name after 'as'");
      spec = { kind: "namespace", alias: aliasTok.value, pos: aliasTok.pos };
    } else if (this.checkPunc("{")) {
      this.advance();
      const items: ImportItem[] = [];
      this.skipNewlines();
      if (!this.checkPunc("}")) {
        while (true) {
          this.skipNewlines();
          const nameTok = this.expectIdent("imported name inside '{ ... }'");
          let local = nameTok.value;
          if (this.checkKw("as")) {
            this.advance();
            const aliasTok = this.expectIdent("local name after 'as'");
            local = aliasTok.value;
          }
          items.push({ imported: nameTok.value, local, pos: nameTok.pos });
          this.skipNewlines();
          if (this.checkPunc(",")) {
            this.advance();
            this.skipNewlines();
            if (this.checkPunc("}")) {
              this.advance();
              break;
            }
            continue;
          }
          if (this.checkPunc("}")) {
            this.advance();
            break;
          }
          throw this.error(
            `Expected ',' or '}' in import list, got ${this.describe(this.peek())}.`,
            this.peek(),
            'Example: import { add, pi as PI } from "./math.tsumu"',
          );
        }
      } else {
        this.advance();
      }
      spec = { kind: "named", items };
    } else {
      throw this.error(
        `Expected '{' or '*' after 'import', got ${this.describe(this.peek())}.`,
        this.peek(),
        'Use: import { name } from "./module.tsumu" or import * as ns from "./module.tsumu"',
      );
    }
    if (!this.checkKw("from")) {
      throw this.error(
        `Expected 'from' after the import list, got ${this.describe(this.peek())}.`,
        this.peek(),
        'Example: import { add } from "./math.tsumu"',
      );
    }
    this.advance();
    const fromTok = this.peek();
    if (fromTok.kind !== "string" && fromTok.kind !== "str_start") {
      throw this.error(`Expected a module path string after 'from', got ${this.describe(fromTok)}.`, fromTok, 'Example: from "./math.tsumu"');
    }
    const from = this.parseModuleSpecifier();
    return { kind: "Import", spec, from, fromPos: fromTok.pos, pos: kw.pos };
  }

  parseModuleSpecifier(): string {
    const tok = this.peek();
    if (tok.kind === "string") {
      this.advance();
      return tok.value;
    }
    if (tok.kind === "str_start") {
      const expr = this.parseStringExpr();
      if (expr.kind === "Literal" && typeof expr.value === "string") return expr.value;
      throw this.error("Module paths cannot use string interpolation.", tok, 'Use a plain string such as "./math.tsumu".');
    }
    throw this.error(`Expected a module path string, got ${this.describe(tok)}.`, tok);
  }

  parseExport(): Stmt {
    const kw = this.advance(); // export
    const t = this.peek();
    if (t.kind === "ident" && t.value === "fn") {
      return { kind: "Export", decl: this.parseFnDecl(false), pos: kw.pos };
    }
    if (t.kind === "ident" && t.value === "tool") {
      return { kind: "Export", decl: this.parseFnDecl(true), pos: kw.pos };
    }
    if (t.kind === "ident" && t.value === "let") {
      return { kind: "Export", decl: this.parseLet(), pos: kw.pos };
    }
    throw this.error(
      `Expected 'fn', 'let', or 'tool' after 'export', got ${this.describe(t)}.`,
      t,
      "Example: export fn add(a, b) { return a + b }",
    );
  }

  parseLet(): Stmt {
    const kw = this.advance();
    const nameTok = this.expectIdent("variable name after 'let'");
    if (!this.checkOp("=")) {
      throw this.error(
        `Expected '=' after variable name '${nameTok.value}', got ${this.describe(this.peek())}.`,
        this.peek(),
        `Write: let ${nameTok.value} = <value>`,
      );
    }
    this.advance();
    const init = this.parseExpr(0);
    return { kind: "Let", name: nameTok.value, init, pos: kw.pos };
  }

  normalizeType(tok: Token): string {
    const t = TYPE_ALIASES[tok.value.toLowerCase()];
    if (!t) {
      throw this.error(
        `Unknown type '${tok.value}' in parameter annotation.`,
        tok,
        "Expected one of: string, number, bool, list, map, any.",
      );
    }
    return t;
  }

  parseParams(): Param[] {
    this.expectPunc("(");
    const params: Param[] = [];
    this.skipNewlines();
    if (this.checkPunc(")")) {
      this.advance();
      return params;
    }
    while (true) {
      const nameTok = this.expectIdent("parameter name");
      let type: string | null = null;
      if (this.checkPunc(":")) {
        this.advance();
        const typeTok = this.expectIdent("type name after ':'");
        type = this.normalizeType(typeTok);
      }
      params.push({ name: nameTok.value, type, pos: nameTok.pos });
      this.skipNewlines();
      if (this.checkPunc(",")) {
        this.advance();
        this.skipNewlines();
        if (this.checkPunc(")")) {
          this.advance();
          break;
        }
        continue;
      }
      if (this.checkPunc(")")) {
        this.advance();
        break;
      }
      throw this.error(
        `Expected ',' or ')' after parameter '${nameTok.value}', got ${this.describe(this.peek())}.`,
      );
    }
    return params;
  }

  parseFnBody(what: string): FnBody {
    this.skipNewlines();
    if (this.checkOp("=>")) {
      this.advance();
      this.skipNewlines();
      const expr = this.parseExpr(0);
      return { kind: "expr", expr };
    }
    if (!this.checkPunc("{")) {
      throw this.error(
        `Expected '{' or '=>' after ${what} parameters, got ${this.describe(this.peek())}.`,
        this.peek(),
        'Write a block body fn f(x) { return x }, or an expression body fn(x) => x * 2.',
      );
    }
    const block = this.parseBlock();
    return { kind: "block", stmts: block.stmts };
  }

  parseFnDecl(isTool: boolean): Stmt {
    const kw = this.advance(); // fn or tool
    const nameTok = this.expectIdent(isTool ? "'tool' name" : "function name after 'fn'");
    const params = this.parseParams();
    const body = this.parseFnBody(isTool ? "tool" : "function");
    let description: string | null = null;
    if (isTool && body.kind === "block") {
      const first = body.stmts[0];
      if (
        first &&
        first.kind === "ExprStmt" &&
        first.expr.kind === "Literal" &&
        typeof first.expr.value === "string"
      ) {
        description = first.expr.value;
        body.stmts.shift();
      }
    }
    return {
      kind: "FnDecl",
      name: nameTok.value,
      params,
      body,
      isTool,
      description,
      pos: kw.pos,
    };
  }

  parseFnExpr(fnTok: Token): Expr {
    let name: string | null = null;
    if (this.peek().kind === "ident" && this.peek(1).kind === "punc" && this.peek(1).value === "(") {
      name = this.advance().value;
    }
    const params = this.parseParams();
    const body = this.parseFnBody("function");
    return { kind: "Fn", name, params, body, pos: fnTok.pos };
  }

  parseReturn(): Stmt {
    const kw = this.advance();
    const t = this.peek();
    if (
      t.kind === "newline" ||
      t.kind === "eof" ||
      (t.kind === "punc" && (t.value === ";" || t.value === "}"))
    ) {
      return { kind: "Return", value: null, pos: kw.pos };
    }
    const value = this.parseExpr(0);
    return { kind: "Return", value, pos: kw.pos };
  }

  parseThrow(): Stmt {
    const kw = this.advance();
    const value = this.parseExpr(0);
    return { kind: "Throw", value, pos: kw.pos };
  }

  parseIf(): Stmt {
    const kw = this.advance();
    const branches: { cond: Expr; body: Block }[] = [];
    const cond = this.parseExpr(0);
    this.skipNewlines();
    branches.push({ cond, body: this.parseBlock() });
    let elseBody: Block | null = null;
    while (true) {
      const save = this.i;
      this.skipNewlines();
      if (this.checkKw("else")) {
        this.advance();
        this.skipNewlines();
        if (this.checkKw("if")) {
          this.advance();
          const c = this.parseExpr(0);
          this.skipNewlines();
          const b = this.parseBlock();
          branches.push({ cond: c, body: b });
          continue;
        }
        elseBody = this.parseBlock();
        break;
      }
      this.i = save;
      break;
    }
    return { kind: "If", branches, elseBody, pos: kw.pos };
  }

  parseWhile(): Stmt {
    const kw = this.advance();
    const cond = this.parseExpr(0);
    this.skipNewlines();
    const body = this.parseBlock();
    return { kind: "While", cond, body, pos: kw.pos };
  }

  parseFor(): Stmt {
    const kw = this.advance();
    const first = this.expectIdent("loop variable after 'for'");
    const names = [first.value];
    if (this.checkPunc(",")) {
      this.advance();
      const second = this.expectIdent("second loop variable after ','");
      names.push(second.value);
    }
    if (!this.checkKw("in")) {
      throw this.error(
        `Expected 'in' after loop variable${names.length > 1 ? "s" : ""}, got ${this.describe(this.peek())}.`,
        this.peek(),
        "Example: for item in items { ... }",
      );
    }
    this.advance();
    const iterable = this.parseExpr(0);
    this.skipNewlines();
    const body = this.parseBlock();
    return { kind: "For", names, iterable, body, pos: kw.pos };
  }

  parseTry(): Stmt {
    const kw = this.advance();
    this.skipNewlines();
    const body = this.parseBlock();
    this.skipNewlines();
    if (!this.checkKw("catch")) {
      throw this.error(
        `Expected 'catch' after the try block, got ${this.describe(this.peek())}.`,
        this.peek(),
        "Syntax: try { ... } catch e { ... }",
      );
    }
    this.advance();
    this.skipNewlines();
    let catchVar: string | null = null;
    if (this.peek().kind === "ident") {
      catchVar = this.advance().value;
      this.skipNewlines();
    }
    const handler = this.parseBlock();
    return { kind: "Try", body, catchVar, handler, pos: kw.pos };
  }

  // ------------------------------------------------------------ expressions

  infixInfo(tok: Token): InfixInfo | null {
    if (tok.kind === "op") {
      switch (tok.value) {
        case "=":
        case "+=":
        case "-=":
        case "*=":
        case "/=":
        case "%=":
          return { lbp: 10, rbp: 10, kind: "assign", op: tok.value };
        case "??":
          return { lbp: 20, rbp: 21, kind: "logical", op: "??" };
        case "||":
          return { lbp: 25, rbp: 26, kind: "logical", op: "or" };
        case "&&":
          return { lbp: 30, rbp: 31, kind: "logical", op: "and" };
        case "|>":
          return { lbp: 35, rbp: 36, kind: "pipeline", op: "|>" };
        case "==":
        case "!=":
          return { lbp: 40, rbp: 41, kind: "binary", op: tok.value };
        case "<":
        case "<=":
        case ">":
        case ">=":
          return { lbp: 45, rbp: 46, kind: "binary", op: tok.value };
        case "+":
        case "-":
          return { lbp: 50, rbp: 51, kind: "binary", op: tok.value };
        case "*":
        case "/":
        case "%":
          return { lbp: 60, rbp: 61, kind: "binary", op: tok.value };
        case "**":
          return { lbp: 75, rbp: 75, kind: "binary", op: "**" };
      }
    }
    if (tok.kind === "ident") {
      if (tok.value === "or") return { lbp: 25, rbp: 26, kind: "logical", op: "or" };
      if (tok.value === "and") return { lbp: 30, rbp: 31, kind: "logical", op: "and" };
      if (tok.value === "in") return { lbp: 45, rbp: 46, kind: "binary", op: "in" };
    }
    return null;
  }

  parseExpr(minBp = 0): Expr {
    this.skipNewlines();
    let left = this.parsePrefix();

    while (true) {
      // Postfix operators must stay on the same line.
      const cur = this.peek();
      if (
        cur.kind === "punc" &&
        (cur.value === "." || cur.value === "(" || cur.value === "[")
      ) {
        left = this.parsePostfix(left);
        continue;
      }

      // Infix operators may continue on the next line.
      const save = this.i;
      this.skipNewlines();
      const opTok = this.peek();
      const info = this.infixInfo(opTok);
      if (!info || info.lbp < minBp) {
        this.i = save;
        break;
      }
      this.advance();

      if (info.kind === "assign") {
        if (
          !(
            left.kind === "Ident" ||
            left.kind === "Index" ||
            left.kind === "Member"
          )
        ) {
          throw new LumiSyntaxError(
            "Invalid assignment target.",
            opTok.pos,
            "You can assign to a variable (x = 1), an index (a[0] = 1), or a property (a.key = 1). Use '==' for comparison.",
          );
        }
        const value = this.parseExpr(info.rbp);
        left = {
          kind: "Assign",
          op: info.op as AssignOp,
          target: left,
          value,
          pos: opTok.pos,
        };
      } else if (info.kind === "pipeline") {
        // Parse only a postfix expression on the right: `x |> f(a)` or `x |> obj.f`.
        const right = this.parsePostfixOnly();
        left = this.makePipeline(left, right);
      } else if (info.kind === "logical") {
        const right = this.parseExpr(info.rbp);
        left = {
          kind: "Logical",
          op: info.op as "and" | "or" | "??",
          left,
          right,
          pos: opTok.pos,
        };
      } else {
        const right = this.parseExpr(info.rbp);
        left = { kind: "Binary", op: info.op, left, right, pos: opTok.pos };
      }
    }
    return left;
  }

  parsePostfixOnly(): Expr {
    let left = this.parsePrefix();
    while (true) {
      const cur = this.peek();
      if (
        cur.kind === "punc" &&
        (cur.value === "." || cur.value === "(" || cur.value === "[")
      ) {
        left = this.parsePostfix(left);
      } else {
        break;
      }
    }
    return left;
  }

  makePipeline(left: Expr, right: Expr): Expr {
    if (right.kind === "Call") {
      return {
        kind: "Call",
        callee: right.callee,
        args: [left, ...right.args],
        pos: right.pos,
      };
    }
    return { kind: "Call", callee: right, args: [left], pos: right.pos };
  }

  parsePostfix(left: Expr): Expr {
    const tok = this.advance();
    if (tok.value === ".") {
      const nameTok = this.peek();
      if (nameTok.kind !== "ident") {
        throw this.error(`Expected a property name after '.', got ${this.describe(nameTok)}.`, nameTok);
      }
      this.advance();
      return { kind: "Member", object: left, name: nameTok.value, pos: tok.pos };
    }
    if (tok.value === "(") {
      const args = this.parseDelimitedExprs(")", "argument list");
      return { kind: "Call", callee: left, args, pos: left.pos };
    }
    // "["
    this.skipNewlines();
    const index = this.parseExpr(0);
    this.skipNewlines();
    this.expectPunc("]", "to close the index expression");
    return { kind: "Index", object: left, index, pos: tok.pos };
  }

  parseDelimitedExprs(close: string, what: string): Expr[] {
    const items: Expr[] = [];
    this.skipNewlines();
    if (this.checkPunc(close)) {
      this.advance();
      return items;
    }
    while (true) {
      this.skipNewlines();
      items.push(this.parseExpr(0));
      this.skipNewlines();
      if (this.checkPunc(",")) {
        this.advance();
        this.skipNewlines();
        if (this.checkPunc(close)) {
          this.advance();
          return items;
        }
        continue;
      }
      if (this.checkPunc(close)) {
        this.advance();
        return items;
      }
      throw this.error(
        `Expected ',' or '${close}' in ${what}, got ${this.describe(this.peek())}.`,
        this.peek(),
        "Separate items with commas.",
      );
    }
  }

  parsePrefix(): Expr {
    this.skipNewlines();
    const tok = this.peek();

    if (tok.kind === "number") {
      this.advance();
      return { kind: "Literal", value: Number(tok.value), pos: tok.pos };
    }
    if (tok.kind === "string") {
      this.advance();
      return { kind: "Literal", value: tok.value, pos: tok.pos };
    }
    if (tok.kind === "str_start") {
      return this.parseStringExpr();
    }
    if (tok.kind === "ident") {
      switch (tok.value) {
        case "true":
          this.advance();
          return { kind: "Literal", value: true, pos: tok.pos };
        case "false":
          this.advance();
          return { kind: "Literal", value: false, pos: tok.pos };
        case "null":
          this.advance();
          return { kind: "Literal", value: null, pos: tok.pos };
        case "not":
          this.advance();
          return { kind: "Unary", op: "not", argument: this.parseExpr(35), pos: tok.pos };
        case "fn": {
          this.advance();
          return this.parseFnExpr(tok);
        }
        default:
          this.advance();
          return { kind: "Ident", name: tok.value, pos: tok.pos };
      }
    }
    if (tok.kind === "op") {
      if (tok.value === "-" || tok.value === "+") {
        this.advance();
        return { kind: "Unary", op: tok.value, argument: this.parseExpr(70), pos: tok.pos };
      }
      if (tok.value === "!") {
        this.advance();
        return { kind: "Unary", op: "not", argument: this.parseExpr(35), pos: tok.pos };
      }
    }
    if (tok.kind === "punc") {
      if (tok.value === "(") {
        this.advance();
        this.skipNewlines();
        const inner = this.parseExpr(0);
        this.skipNewlines();
        this.expectPunc(")", "after parenthesized expression");
        return inner;
      }
      if (tok.value === "[") {
        this.advance();
        const items = this.parseDelimitedExprs("]", "list literal");
        return { kind: "List", items, pos: tok.pos };
      }
      if (tok.value === "{") {
        return this.parseMapLiteral();
      }
    }

    let hint: string | null = null;
    if (tok.kind === "op" && tok.value === "=") {
      hint = "Use '==' for comparison. Assignment needs something on the left, e.g. x = 1.";
    } else if (tok.kind === "punc" && tok.value === "}") {
      hint = "Check for a missing value or an extra comma before '}'.";
    }
    throw this.error(`Unexpected ${this.describe(tok)}.`, tok, hint);
  }

  parseStringExpr(): Expr {
    const startTok = this.advance(); // str_start
    const parts: (string | Expr)[] = [];
    while (true) {
      const tok = this.peek();
      if (tok.kind === "str_text") {
        this.advance();
        parts.push(tok.value);
        continue;
      }
      if (tok.kind === "interp_start") {
        this.advance();
        this.skipNewlines();
        const expr = this.parseExpr(0);
        this.skipNewlines();
        const closeTok = this.peek();
        if (closeTok.kind !== "interp_end") {
          throw this.error(
            `Expected '}' to close the string interpolation, got ${this.describe(closeTok)}.`,
            closeTok,
          );
        }
        this.advance();
        parts.push(expr);
        continue;
      }
      if (tok.kind === "str_end") {
        this.advance();
        break;
      }
      throw this.error(`Unexpected ${this.describe(tok)} inside string.`, tok);
    }
    const hasExpr = parts.some((p) => typeof p !== "string");
    if (!hasExpr) {
      return { kind: "Literal", value: parts.join(""), pos: startTok.pos };
    }
    return { kind: "Interp", parts, pos: startTok.pos };
  }

  parseMapLiteral(): Expr {
    const open = this.advance(); // "{"
    const entries: { key: string; value: Expr }[] = [];
    this.skipNewlines();
    if (this.checkPunc("}")) {
      this.advance();
      return { kind: "Map", entries, pos: open.pos };
    }
    while (true) {
      this.skipNewlines();
      const keyTok = this.peek();
      let key: string;
      if (keyTok.kind === "ident") {
        key = keyTok.value;
        this.advance();
      } else if (keyTok.kind === "string") {
        key = keyTok.value;
        this.advance();
      } else if (keyTok.kind === "str_start") {
        const keyExpr = this.parseStringExpr();
        if (keyExpr.kind !== "Literal" || typeof keyExpr.value !== "string") {
          throw this.error("Map keys cannot use string interpolation.", keyTok);
        }
        key = keyExpr.value;
      } else if (keyTok.kind === "number") {
        throw this.error(
          "Map keys must be strings or identifiers, not numbers.",
          keyTok,
          `Wrap the key in quotes: {"${keyTok.value}": ...}`,
        );
      } else {
        throw this.error(
          `Expected a map key (identifier or string), got ${this.describe(keyTok)}.`,
          keyTok,
        );
      }
      this.skipNewlines();
      this.expectPunc(":", `after map key '${key}'`);
      this.skipNewlines();
      const value = this.parseExpr(0);
      entries.push({ key, value });
      this.skipNewlines();
      if (this.checkPunc(",")) {
        this.advance();
        this.skipNewlines();
        if (this.checkPunc("}")) {
          this.advance();
          break;
        }
        continue;
      }
      if (this.checkPunc("}")) {
        this.advance();
        break;
      }
      throw this.error(
        `Expected ',' or '}' in map literal, got ${this.describe(this.peek())}.`,
        this.peek(),
        "Separate entries with commas.",
      );
    }
    return { kind: "Map", entries, pos: open.pos };
  }
}

export function parseProgram(source: string): Program {
  const tokens = new Lexer(source).tokenize();
  return new Parser(tokens).parseProgram();
}

export type { Pos };
