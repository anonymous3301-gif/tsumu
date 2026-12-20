// Abstract syntax tree for Tsumu.

import type { Pos } from "./errors.ts";

export interface Program {
  kind: "Program";
  body: Stmt[];
  pos: Pos;
}

export interface Block {
  kind: "Block";
  stmts: Stmt[];
  pos: Pos;
}

export interface Param {
  name: string;
  type: string | null; // canonical: string | number | bool | list | map | any
  pos: Pos;
}

export type FnBody =
  | { kind: "block"; stmts: Stmt[] }
  | { kind: "expr"; expr: Expr };

export interface ImportItem {
  imported: string;
  local: string;
  pos: Pos;
}

export type ImportSpec =
  | { kind: "named"; items: ImportItem[] }
  | { kind: "namespace"; alias: string; pos: Pos };

export type Stmt =
  | { kind: "Import"; spec: ImportSpec; from: string; fromPos: Pos; pos: Pos }
  | { kind: "Export"; decl: Stmt; pos: Pos }
  | { kind: "Let"; name: string; init: Expr; pos: Pos }
  | {
      kind: "FnDecl";
      name: string;
      params: Param[];
      body: FnBody;
      isTool: boolean;
      description: string | null;
      pos: Pos;
    }
  | { kind: "Return"; value: Expr | null; pos: Pos }
  | { kind: "If"; branches: { cond: Expr; body: Block }[]; elseBody: Block | null; pos: Pos }
  | { kind: "While"; cond: Expr; body: Block; pos: Pos }
  | { kind: "For"; names: string[]; iterable: Expr; body: Block; pos: Pos }
  | { kind: "Try"; body: Block; catchVar: string | null; handler: Block; pos: Pos }
  | { kind: "Throw"; value: Expr; pos: Pos }
  | { kind: "Break"; pos: Pos }
  | { kind: "Continue"; pos: Pos }
  | { kind: "ExprStmt"; expr: Expr; pos: Pos };

export type AssignOp = "=" | "+=" | "-=" | "*=" | "/=" | "%=";

export type Expr =
  | { kind: "Literal"; value: null | boolean | number | string; pos: Pos }
  | { kind: "Interp"; parts: (string | Expr)[]; pos: Pos }
  | { kind: "Ident"; name: string; pos: Pos }
  | { kind: "List"; items: Expr[]; pos: Pos }
  | { kind: "Map"; entries: { key: string; value: Expr }[]; pos: Pos }
  | { kind: "Fn"; name: string | null; params: Param[]; body: FnBody; pos: Pos }
  | { kind: "Unary"; op: "-" | "+" | "not"; argument: Expr; pos: Pos }
  | { kind: "Binary"; op: string; left: Expr; right: Expr; pos: Pos }
  | { kind: "Logical"; op: "and" | "or" | "??"; left: Expr; right: Expr; pos: Pos }
  | { kind: "Assign"; op: AssignOp; target: Expr; value: Expr; pos: Pos }
  | { kind: "Call"; callee: Expr; args: Expr[]; pos: Pos }
  | { kind: "Index"; object: Expr; index: Expr; pos: Pos }
  | { kind: "Member"; object: Expr; name: string; pos: Pos };
