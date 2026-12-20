# Tsumu（積む／紡ぐ）— AI時代のためのスクリプト言語（prototype v0.4）

> ツールとエージェントを「言語の一級市民」にした、AIと人間が一緒に書くためのスクリプト言語。
> 英語版: [README.md](README.md)
> 名前は仮称です（GitHub に `abshrimp/tsumu`、npm に `tsumu` が既存のため、npm パッケージ名は `tsumu-lang` を使用。本格公開時には名称・商標の再確認を推奨）。

LLMがコードを書く時代、言語の勝敗を分けるのは人間の書きやすさだけではなくなりました。
**「AIが正しく生成・修正できるか」「AIエージェントの道具立てを言語自体が持ち、安全に実行できるか」**——Tsumu はそこを設計の中心に置いた、TypeScript 製の小さなインタプリタです。

```
tool add(a: number, b: number) {
  "Add two numbers."
  return a + b
}

let helper = agent({
  instructions: "You are a concise assistant. Use tools when they help.",
  tools: [add],
  auto_tools: [add]
})
print(helper.run("What is 2 + 3?"))
```

## 特徴

- **AIネイティブ**：`tool` 宣言・`agent(...)`・`ai.ask()`・`ai.chat()` が組み込み。型注釈から JSON Schema を自動生成し、tool-calling ループを実行。モデルが渡したツール引数は型注釈で実行時検証し、欠落・型違いは実行せず `Error` を返してモデルに再試行させます。OpenAI 互換の chat completions プロトコルに対応（OpenAI・Ollama・vLLM・LM Studio など）。
- **モジュール機構（v0.4）**：`import { add, pi as PI } from "./math.tsumu"` と `import * as math from "./math.tsumu"`、明示的な `export fn / export let / export tool`。各モジュールは 1 回だけ評価してキャッシュ、循環は検出、エラーにはインポート連鎖（`imported from …`）を表示。REPL からも import 可能。
- **安全な実行（v0.2）**：ファイル・ネットワーク・環境変数・AI 通信は **デフォルト拒否**。`--allow-read` / `--allow-net` などで明示許可した範囲だけ使える。エージェントのツール呼び出しは既定で **承認必須**（`auto_tools` / `--approve-tools` / 対話確認 / `:approve`）。HTTP リダイレクトは 1 ホップごとに許可ホストを検査。
- **MCP クライアント（v0.3）**：stdio の Model Context Protocol サーバー（`initialize` / `tools/list` / `tools/call`）に接続し、そのツールをエージェントに渡せる。サーバーは `--mcp=<config.json>` で実行者が明示許可したものだけを、`mcp.connect(name)` を呼んだときに遅延起動。MCP ツールも同じ承認パイプライン（正規名 `mcp:<server>/<tool>`、`auto_tools` では自動承認不可）と `inputSchema` 検証を通る。
- **AIが書きやすい文法**：明示的な `{}`、文脈キーワード（`type` や `model` をそのまま変数名・マップキーにできる）、`fn name(...) {}` と `fn(...) => 式` の一貫した関数記法。
- **データ処理に強い**：`|>` パイプライン、`map` / `filter` / `reduce` / `sort`、メソッドチェーン、JSON 風の `{key: value}`、文字列補間 `"Hello, {name}"`、`"""` マルチライン文字列。
- **直感的なエラー**：Rust 風コードフレーム＋キャレット＋ヒント＋ `Did you mean ...?` 候補＋スタックトレース。
- **依存ゼロのコア**：Node.js 24 の TypeScript 実行（型ストリップ）でビルド不要。評価器は async ベースで、HTTP / AI 呼び出しと相性が良い。

## すぐ試す

### インストール

配布ビルド（`dist/` の JavaScript）は **Node.js 20 以上**で動きます。ソースから直接実行する場合は TypeScript を型ストリップ実行できる **Node.js 23.6 以上**（24 推奨）が必要です。

```powershell
# ソースからビルドして CLI を使う
git clone https://github.com/anonymous3301-gif/tsumu.git
cd tsumu
npm.cmd ci
npm.cmd run build
npm.cmd link          # dist の bin をリンク（または npm.cmd pack してできる tgz を npm install -g）
tsumu --version

# npm に公開後は（パッケージ名は tsumu-lang）:
# npm install -g tsumu-lang
# npx -y tsumu-lang --version
```

### すぐ試す（ソースから）

```powershell
cd path\to\tsumu

node bin/tsumu.ts run examples/tour.tsumu       # 言語ツアー
node bin/tsumu.ts run examples/pipeline.tsumu   # データ集計パイプライン
node bin/tsumu.ts --allow-read=examples/csv_report/sales.csv run examples/csv_report/main.tsumu examples/csv_report/sales.csv   # エンドツーエンド実例（CSV集計 CLI）
node bin/tsumu.ts repl                          # 対話 REPL
node bin/tsumu.ts eval "print(1 + 2)"
node tests/run.ts                               # テスト（50件）
node node_modules/typescript/bin/tsc --noEmit   # 型チェック
```

`tsumu.cmd` を置いてあるので cmd / PowerShell からは `.\tsumu.cmd run examples\tour.tsumu` でも動きます。
（このマシンでは PowerShell の実行ポリシーで `npm.ps1` が止められるため、npm スクリプトは `npm.cmd test` のように `.cmd` を付けてください。）

## 30秒ツアー

```tsumu
// 関数とクロージャ
fn fib(n) {
  if n <= 1 { return n }
  return fib(n - 1) + fib(n - 2)
}
let double = fn(x) => x * 2
print(fib(10), double(21))            // 55 42

// パイプラインとメソッド
let total = range(1, 11)
  |> filter(fn(n) => n % 2 == 0)
  |> map(fn(n) => n * n)
  |> sum()
print("sum = {total}")                // sum = 220

// マップと文字列補間
let user = {name: "Aki", roles: ["admin", "editor"]}
print("{user.name}: {user.roles.join(', ')}")   // Aki: admin, editor

// エラー処理
try { let _ = 1 / 0 } catch e { print(e.message) }
```

言語の詳細は **[docs/LANGUAGE.md](docs/LANGUAGE.md)** を参照してください。

## AI 機能を試す

`examples/agent.tsumu` がツールを使うエージェントの例です。OpenAI 互換 API、またはローカルの Ollama で動きます。
**ネットワークはデフォルト拒否**なので、`--allow-net=<ホスト>` で接続先を指定します。

```powershell
# OpenAI（または OpenAI 互換 API）
$env:TSUMU_API_KEY = "sk-..."
node bin/tsumu.ts --allow-net=api.openai.com run examples/agent.tsumu

# Ollama（ローカル）
$env:TSUMU_BASE_URL = "http://localhost:11434/v1"
$env:TSUMU_MODEL = "llama3.2"          # インストール済みモデル名に合わせる
node bin/tsumu.ts --allow-net=localhost:11434 run examples/agent.tsumu
```

| 環境変数 | 意味 | 既定値 |
|---|---|---|
| `TSUMU_BASE_URL` | OpenAI 互換 API のベース URL | API キーがあれば `https://api.openai.com/v1`、なければ `http://localhost:11434/v1`（Ollama） |
| `TSUMU_API_KEY` | API キー（`OPENAI_API_KEY` も可） | ローカル接続時は不要 |
| `TSUMU_MODEL` | モデル名 | `gpt-4o-mini`（ローカル時は `llama3.2`） |

`base_url` / `api_key` / `model` / `temperature` / `max_tokens` は `ai.ask(..., { ... })` や `agent({ ... })` のマップからも渡せます。

### MCP サーバーのツールを使う

`examples/mcp_agent.tsumu` は同梱のローカル MCP サーバー（`examples/mcp_math_server.mjs`：`add` / `multiply`）をエージェントから使う例です。

```powershell
# MCP 設定は実行者が --mcp で渡す（中身を実行する責任は実行者）
# MCP ツールは auto_tools では自動承認されないので --approve-tools で正規名を許可
$env:TSUMU_API_KEY = "sk-..."
node bin/tsumu.ts --mcp=examples/mcp.json --approve-tools=mcp:math/add,mcp:math/multiply --allow-net=api.openai.com run examples/mcp_agent.tsumu
```

MCP ツールだけを直接呼ぶこともできます（LLM 不要）：

```tsumu
let math = mcp.connect("math")
print(math.tools.map(fn(t) => t.name))        // ["add", "multiply"]
print(math.call("add", {a: 2, b: 3}))         // 5（承認 → inputSchema 検証 → tools/call）
mcp.disconnect("math")
```

```powershell
node bin/tsumu.ts --mcp=examples/mcp.json --approve-tools=mcp:math/add --trace-tools eval "let m = mcp.connect('math'); print(m.call('add', {a: 2, b: 3}))"
```

- 設定ファイル形式：`{ "servers": { "<name>": { "command": "node", "args": ["server.mjs"], "env": {}, "cwd": ".", "timeout_ms": 30000, "startup_timeout_ms": 15000, "inherit_env": false } } }`
- スクリプトはサーバー名を参照できるだけで、コマンドや引数は指定できません。設定に書かれていても `mcp.connect(name)` を呼ぶまで spawn されません。
- MCP ツールのポリシー名・監査名は `mcp:<server>/<tool>`（モデルに見える関数名は `mcp__<server>__<tool>`）。`auto_tools` では自動承認できず、実行者の `--approve-tools=mcp:math/add`・対話承認・`:approve mcp:math/add` が必要です。既定は拒否。
- ツール引数はサーバーの `inputSchema` で承認前に検証し、不正なら実行せず `Error: invalid arguments ...` をモデルに返します。
- MCP サーバーは Tsumu のサンドボックス外の別プロセスです。子プロセスには最小限の環境変数だけを渡し、タイムアウト・stdout 8 MiB 上限・結果 256 KiB 上限・終了時 kill を実装しています。詳細と残るリスクは **[docs/SECURITY.md](docs/SECURITY.md)** を参照。

### エンドツーエンド実例：CSV 集計＋LLM 要約 CLI

`examples/csv_report/` は、`csv.tsumu`（CSV 解析・集計）、`ai_summary.tsumu`（`ai.ask` で要約）、`main.tsumu`（CLI と権限の実演）に分割した実例です。

```powershell
# 集計だけ（file.read の許可だけ必要。import はエントリーディレクトリ内なので許可不要）
node bin/tsumu.ts --allow-read=examples/csv_report/sales.csv run examples/csv_report/main.tsumu examples/csv_report/sales.csv
# → rows: 8 / by region (amount): 1. Tokyo: 48600 … total: 119400

# LLM 要約つき（+ ネットワーク許可。OpenAI の例）
$env:TSUMU_API_KEY = "sk-..."
node bin/tsumu.ts --allow-read=examples/csv_report/sales.csv --allow-net=api.openai.com run examples/csv_report/main.tsumu examples/csv_report/sales.csv --ai
```

許可なしで実行すると `Permission denied: reading 'examples/csv_report/sales.csv'` とヒントが出るので、権限モデルの効きも同時に確認できます。

### 実 LLM での e2e チェック

モック以外に、実モデルでツール呼び出しを 1 本確認するスクリプトを用意しています（環境変数を設定して実行）。

```powershell
node tests/e2e-real.ts     # 21 * 2 を multiply ツール経由で解かせ、42 とツール呼び出しを確認
```

設定がなければスキップされます。検証状況は「現状と制限」を参照してください。

### 仕組み（agent のループ）

1. `agent({ instructions, tools, auto_tools, ... })` でエージェントを作る。`tool` 関数の引数型から JSON Schema を自動生成。
2. `helper.run("質問")` が chat completions API を呼ぶ（送信先ホストは `--allow-net` の範囲内である必要あり）。
3. モデルが `tool_calls` を返したら、**引数を型注釈で検証**（欠落・型違いはツールを実行せず `Error` として返す）し、**ツール承認を判定**（`auto_tools` → 実行者ルール → 対話確認）。
4. 承認されたツールだけを実行し、結果を `role: "tool"` メッセージとして返す。拒否・検証エラー・ツール内エラー・不正な引数 JSON はクラッシュせず `Error: ...` としてモデルに返す。
5. 最終回答が返るまで繰り返す（`max_steps` で上限、既定 8）。

## セキュリティ（権限モデルとツール承認）

詳細は **[docs/SECURITY.md](docs/SECURITY.md)**（脅威モデル・判定順序・残っている制限）。

### 1. ケイパビリティ：デフォルト拒否

```powershell
# 何も許可しなければ file / http / env / AI はすべて拒否される
node bin/tsumu.ts eval 'print(file.read("secret.txt"))'   # Permission denied

# 許可した範囲だけ使える
node bin/tsumu.ts --allow-read=./data --allow-write=./out script.tsumu
node bin/tsumu.ts --allow-net=api.openai.com run examples/agent.tsumu
node bin/tsumu.ts --allow-env=TSUMU_API_KEY script.tsumu
node bin/tsumu.ts --allow-all script.tsumu
```

| フラグ | 許可するもの | 値の書き方 |
|---|---|---|
| `--allow-read[=paths]` | `file.read` / `file.exists` | カンマ区切りのファイル/ディレクトリ（配下すべて） |
| `--allow-write[=paths]` | `file.write` | 同上 |
| `--allow-net[=hosts]` | `http.*` / `ai.*` / `agent.run` の通信 | `host`、`host:port`、`*.example.com`、URL も可 |
| `--allow-env[=names]` | `env()` | カンマ区切りの環境変数名（完全一致） |
| `--allow-all` | 上記すべて | — |

値なし（例：`--allow-read`）はそのカテゴリを無制限に許可します。

### 2. ツール承認：既定で承認必須

- エージェントがツールを呼ぶとき、`auto_tools` に入っていないツールはそのまま実行されません。
- 対話実行（TTY）では `[approval] Agent wants to call tool 'add' with arguments: 2, 3` と確認され、`y` を入力したときだけ実行します。
- 非対話実行（パイプ・CI）では、`--approve-tools=add` などを渡さない限り拒否され、モデルに `Error: permission denied ...` が返ります。

| フラグ | 動作 |
|---|---|
| `--approve-tools[=names]` | 指定ツール（値なしなら全ツール）を自動承認 |
| `--ask-tools[=names]` | `auto_tools` や自動承認を無視して必ず確認へ（実行者による上書き） |
| `--deny-tools[=names]` | 指定ツールを常に拒否（最優先） |
| `--trace-tools` | すべての承認判定を stderr に出力（監査ログ） |

判定順序は **拒否 → 強制確認 → 実行者/スクリプトの自動承認 → 承認者（対話 or ホスト）→ 拒否** です（詳細は docs/SECURITY.md）。
REPL ではプロンプトの代わりに `:approve <tool|all>` / `:revoke` を使います。

```tsumu
tool add(a: number, b: number) { "Add."; return a + b }
tool delete_file(path: string) { "Delete."; ... }   // 危険なツールは auto_tools に入れない

let helper = agent({
  tools: [add, delete_file],
  auto_tools: [add],        // 副作用のないツールだけ自動承認。delete_file は実行者が承認するまで動かない
  ...
})
```

> 注意：`auto_tools` はスクリプト作者の自己申告です。信用しないスクリプトには `--ask-tools` や `--deny-tools` を併用してください。
> MCP ツールは `auto_tools` では自動承認されず、実行者が `--approve-tools=mcp:<server>/<tool>` などで許可する必要があります（詳細は次節と docs/SECURITY.md）。
> また v0.2/v0.3 はプロセスレベルの簡易サンドボックスで、CPU/メモリ上限・DNS リバインディング対策・ツール別ケイパビリティはまだありません。MCP サーバーは Tsumu のケイパビリティ外の別プロセスです（docs/SECURITY.md 参照）。

## CLI

| コマンド | 動作 |
|---|---|
| `tsumu [options] <file.tsumu> [args...]` | スクリプト実行（`args` は `argv` リストに入る） |
| `tsumu [options] run <file> [args...]` | 同上（`run` の後ろにもオプション可） |
| `tsumu [options] eval "<code>"` | コードを評価して終了 |
| `tsumu [options] repl` | 対話 REPL（複数行入力・`:help` / `:approve` / `:revoke` / `:reset` / `:quit`） |
| `tsumu [options]` | REPL（パイプ入力時は標準入力のスクリプトを実行） |
| `tsumu --help` / `--version` | ヘルプ（セキュリティ・MCP オプション一覧を含む） / バージョン |

セキュリティ・MCP オプション：`--allow-read/write/net/env/all`、`--approve-tools` / `--ask-tools` / `--deny-tools` / `--trace-tools`、`--mcp=<config.json>`（複数回指定可）。

オプションは先頭（または `run` の直後）に置きます。スクリプト名より後ろの引数は `argv` としてスクリプトに渡ります。

## プロジェクト構成

```
tsumu/
├─ bin/tsumu.ts          CLI エントリポイント
├─ src/
│  ├─ lexer.ts           字句解析（文字列補間・トリプルクォート対応）
│  ├─ parser.ts          再帰下降＋Pratt パーサ
│  ├─ ast.ts             AST 型
│  ├─ interpreter.ts     ツリーウォーク評価器（async）・ツール承認
│  ├─ capabilities.ts    ケイパビリティサンドボックス（パス/ホスト/環境変数）
│  ├─ schema.ts          JSON Schema サブセット検証器（ツール注釈と MCP inputSchema で共用）
│  ├─ mcp.ts             MCP クライアント（stdio、initialize / tools/list / tools/call）
│  ├─ builtins.ts        標準ライブラリ・メソッド（file/http/env は権限検査つき）
│  ├─ ai.ts              ai.ask / ai.chat / agent（OpenAI 互換、JSON Schema、承認、MCP ツール）
│  ├─ values.ts          値・等価性・表示・JSON 変換
│  ├─ env.ts             スコープ
│  ├─ errors.ts          診断フォーマット（コードフレーム・ヒント・スタック）
│  ├─ cli-options.ts     CLI フラグ解析・セキュリティポリシー構築
│  ├─ cli.ts / repl.ts   CLI / REPL
│  └─ version.ts
├─ examples/             tour / pipeline / agent / mcp_agent / csv_report（csv + ai_summary + main）ほか
├─ tests/run.ts          テストスイート（モック AI サーバー、モック MCP サーバー、サンドボックス、承認、import）
├─ tests/mock-mcp-server.mjs  テスト用の MCP stdio サーバー
├─ tests/fixtures/       モジュールの fixture（import/ と import_outside/）
├─ tests/e2e-real.ts     実 LLM での任意 e2e チェック
├─ docs/LANGUAGE.md      言語リファレンス
├─ docs/SECURITY.md      セキュリティモデル（脅威・権限・限界）
├─ docs/DESIGN.md        設計原則と「世界一シェア」への戦略メモ
└─ package.json / tsconfig.json / tsumu.cmd
```

## 現状（v0.4 プロトタイプ）と制限

**実装済み**：動的型付け、関数・クロージャ・再帰、`if` / `while` / `for`、`try/catch`、`throw`、リスト・マップ・文字列とそのメソッド群、パイプライン、`tool` / `agent` / `ai.*`、HTTP・ファイル・環境変数、JSON、数学関数、REPL、診断、**ケイパビリティサンドボックス（デフォルト拒否）・ツール承認・ツール引数の実行時検証・監査トレース・リダイレクト検査**、**MCP クライアント（stdio、tools、承認・inputSchema 検証・環境変数の最小化・タイムアウト・出力上限つき）**、**モジュール機構（名前付き/名前空間 import、明示 export、1回評価キャッシュ、循環検出、インポート連鎖つきエラー、エントリーディレクトリ境界＋`--allow-read`、REPL 対応）**、**エンドツーエンド実例 `examples/csv_report`（CSV 集計＋LLM 要約 CLI）**、テスト 50 件。

**未実装・制限**：

- パッケージマネージャ、ユーザー定義クラス・構造体（`export { x } from` の再エクスポート、デフォルトエクスポート、動的 `import()`、パッケージ/URL インポートは未対応）
- インポートした束縛は**読み込み時点の値のコピー**（ES Modules のようなライブバインディングではない）。モジュール内の可変状態は関数経由で読む（例：`get_count()`）。再代入はそのモジュール内からのみ
- モジュールの境界は「エントリースクリプトのディレクトリ配下」＋`--allow-read` で許可されたパス。REPL/eval/stdin ではカレントディレクトリがルート。`import` 自体は `--allow-read` 不要（コード実行権限はエントリ実行そのもの）
- 静的型検査（型注釈は `tool` のスキーマ生成とエージェント実行時の引数検証用。ネストした構造の深い検証は一部）
- サンドボックスの強化：CPU・メモリ・コスト上限、DNS リバインディング/IP 制限、ツールごとの権限分離（現状はプロセス全体の許可）。MCP サーバーは Tsumu のケイパビリティ外の別プロセス
- MCP：v0.3 は stdio + `initialize` / `tools/list` / `tools/call` のみ。resources / prompts / sampling / elicitation / Streamable HTTP / OAuth、進捗通知・キャンセル、サーバー別サンドボックスは未対応
- 実 LLM での e2e は未実行（`tests/e2e-real.ts` に用意済み）。Ollama のツール対応差・並列 tool_calls の並列実行は未対応（同一メッセージ内の複数ツール呼び出しは順次実行）
- AI のストリーミング、リトライ/タイムアウト設定、構造化出力、会話履歴の保持、コンテキスト管理、トレース/評価基盤
- 正規表現、`finally`、デフォルト引数、可変長引数、スプレッド、`?.`、三項演算子、ビット演算
- バイトコード VM / JIT、WASM・JS への変換、ネイティブコンパイル
- 本格的な REPL 履歴、補完、フォーマッタ、エディタ拡張

**注意**：`Tsumu` は仮称です。GitHub に同名の no-code サイトビルダー等があるため、公開・商標登録の前には名称の再検討と調査をしてください。

## 世界一シェアへ — 戦略メモ（要約）

言語のシェアは「文法の良さ」ではなく **決め手となるアプリ・プラットフォーム転換・エコシステム** で決まります。Tsumu が狙うのは AI 時代のレイヤーチェンジです。

1. **ニッチから始める**：まず「AI エージェントに渡すツールを Tsumu で書き、安全に実行する」用途に絞る。`tool` の型注釈が JSON Schema に直結し、権限と承認で実行を統制できる。
2. **LLM の自己修正ループに最適化する**：生成しやすい文法、`Did you mean` とコードフレーム、実行前チェック。評価セット（LLM がコードを書いてテストを通すまでの回数・成功率）で既存言語に勝つことを数値目標にする。
3. **埋め込み可能性**：JS/WASM へのコンパイルまたはトランスパイルでブラウザ・Node・エッジ・ノートPC のどこでも動くようにする。既存ランタイムの上に乗る。
4. **エコシステム**：パッケージレジストリ、MCP サーバー生成／クライアント、VSCode 拡張、プレイグラウンド、Jupyter カーネル、教育コンテンツ。
5. **計測とガバナンス**：GitHub コード出現数、パッケージ DL、求人、LLM ベンチマーク（コード生成成功率）で進捗を測り、オープンな仕様プロセスを敷く。

詳細は **[docs/DESIGN.md](docs/DESIGN.md)** に書いています。

## ライセンス

MIT（[LICENSE](LICENSE) 参照）。Copyright (c) 2026 Tsumu contributors。
