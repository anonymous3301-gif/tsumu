# Tsumu セキュリティモデル（v0.2）

Tsumu は「エージェントがツールを自動実行する言語」なので、**何も許可しなければ何もできない** を既定にしています。
この文書は、何が守られて何がまだ守られていないかを説明します。

## 1. 脅威モデル

想定する脅威：

- **プロンプトインジェクション**：エージェントが読んだ外部テキスト（Web、ファイル、ツール結果）に紛れた指示で、モデルが危険なツール呼び出しや引数を選ぶ。
- **モデルの誤り**：存在しないツール、壊れた JSON、意図しないファイルパスや URL を生成する。
- **悪意ある・雑なスクリプト**：`file` / `http` / `env` を使ってホストの情報を読み書きする。

守る主体は **実行する人間（オペレーター）** です。スクリプト作者と実行者が同じ場合でも、モデルが暴走したときの被害を最小化します。

## 2. 2 層の防御

### 第 1 層：ケイパビリティ（既定で全拒否）

`file` / `http` / AI 通信 / `env` は、実行者が明示的に許可した範囲だけ使えます。
許可は CLI フラグ、または埋め込み時の `Interpreter` オプションで与えます。

| 機能 | 既定 | 許可フラグ | 制限の単位 |
|---|---|---|---|
| `file.read` / `file.exists` | 拒否 | `--allow-read=paths` / `--allow-read` | ファイルまたはディレクトリ（配下すべて） |
| `file.write` | 拒否 | `--allow-write=paths` / `--allow-write` | 同上 |
| `http.get` / `http.post`、`ai.*`、`agent.run` の通信 | 拒否 | `--allow-net=hosts` / `--allow-net` | ホスト名（`host`、`host:port`、`*.example.com`、URL 可） |
| `env(name)` | 拒否 | `--allow-env=names` / `--allow-env` | 環境変数名（完全一致） |
| 上記すべて | 拒否 | `--allow-all` | — |

- 値はカンマ区切り。`--allow-read=a,b` は複数指定、`--allow-read`（値なし）は無制限。
- パスはカンマを含められません（将来 `--allow-read` の複数回指定はマージされます）。
- パスは正規化＋シンボリックリンク解決（ベストエフォート）後に、許可パス自身かその配下かを判定します。`..` による脱出や `data2` のような前方一致誤許可は拒否します。
- ネットワークは **リダイレクトの 1 ホップごとに検査** します（`fetch` の自動追跡を使わず最大 5 回まで手動追跡）。許可ホストから未許可ホストへのリダイレクトは拒否されます。クロスオリジンのリダイレクトでは `Authorization` / `Cookie` / `Proxy-Authorization` ヘッダーを落とします。AI の API 呼び出しはリダイレクトを追跡せずエラーにします。
- 拒否時は `Permission denied: ...` と、必要なフラグの具体例をヒントに表示します。拒否は通常のランタイムエラーなので `try/catch` で捕捉も可能です。

### 第 2 層：ツール承認（エージェントのツール呼び出し）

`agent.run()` がモデルの `tool_calls` を実行する前に、Tsumu が必ず承認判定を行います。

**既定：承認なしでは実行しない。**

判定の優先順位（上から）：

1. **拒否リスト**（`--deny-tools=name` / `--deny-tools`）→ 常に拒否。スクリプトの `auto_tools` より強い。
2. **強制確認**（`--ask-tools=name` / `--ask-tools`）→ 自動承認を飛ばして承認者へ。承認者がいなければ拒否。
3. **実行者の自動承認**（`--approve-tools=name` / `--approve-tools`）→ 許可。
4. **スクリプトの `auto_tools`**（`agent({..., auto_tools: [add, weather]})`）→ 許可。
5. **承認者（ホスト）**：
   - CLI で対話実行中（stdin/stdout が TTY）：`[approval] Agent wants to call tool 'name' with arguments: ...` と表示し `[y/N]` で確認。
   - 埋め込み時：`toolPolicy.approver` コールバック。
   - 非対話実行（パイプ・リダイレクト・CI）：承認者がいなければ拒否。
6. 上記以外 → 拒否。

拒否された呼び出しはクラッシュさせず、モデルに
`Error: permission denied for tool 'add': <理由>.` をツール結果として返します。モデルは別の方法で回答するか、理由を説明できます。

`auto_tools` に書けるのは、そのエージェントの `tools` に含まれる `tool` 関数だけです（名前の文字列ではなく関数を直接書く）。宣言にないツール名・`fn`・値は `agent(...)` の時点でエラーになります。

> 重要：`auto_tools` は **スクリプト作者が「このツールは副作用がなく、自動実行してよい」と宣言するもの** です。
> スクリプトを信用しない実行者は `--ask-tools` で強制的に確認に回すか、`--deny-tools` で禁止できます。
> ツールの中身が何をするかに関係なく、ケイパビリティ（第 1 層）が最終的な被害範囲を制限します。

### 監査ログ

`--trace-tools` を付けると、すべての承認判定を stderr に出力します。

```
[tools] ALLOW add(2, 3) — auto_tools in agent config
[tools] DENY  delete_file("important.txt") — operator policy requires approval for this tool, and no approver is available
```

埋め込み時は `toolPolicy.onToolEvent(event)` で同じ情報（ツール名・評価後の引数・許可/拒否・理由）を受け取れます。

## 3. MCP サーバー（信頼境界の外）

v0.3 は stdio MCP クライアント（`initialize` / `notifications/initialized` / `tools/list` / `tools/call`）を内蔵します。
**MCP サーバーは Tsumu のケイパビリティサンドボックスの外で動く別プロセスであり、信頼境界の外** として扱います。

- **起動は実行者（オペレーター）の明示許可制**：`--mcp=<config.json>`（埋め込み時は `InterpreterOptions.mcpServers`）に書かれたサーバーだけが許可されます。スクリプトはサーバー名を参照できるだけで、コマンド・引数・環境変数は指定できません。設定ファイルの中身を実行する責任は実行者にあります。
- **遅延起動**：設定に書いてあっても、スクリプトが `mcp.connect(name)` を呼ぶまで spawn しません。`mcp.servers()` は一覧を返すだけです。
- **環境変数の最小化**：子プロセスには `PATH` / `PATHEXT` / `SYSTEMROOT` など起動に必要な最小限の変数と、設定の `env` だけを渡します（`TSUMU_API_KEY` などは渡しません）。全継承は `"inherit_env": true` を明示した場合のみ。
- **ツール呼び出しの承認**：`agent({mcp: [handle]})` 経由の呼び出しも、直接の `client.call(...)` も、すべて Tsumu の承認パイプラインを通ります。ポリシー名・監査名は `mcp:<server>/<tool>`（例 `mcp:math/add`）。
  - **`auto_tools` では MCP ツールを自動承認できません**（`auto_tools` は Tsumu の `tool` 関数専用）。実行者が `--approve-tools=mcp:math/add`（または `--approve-tools`）、`--ask-tools`、`--deny-tools`、対話プロンプト、REPL の `:approve mcp:math/add`、ホストの `approver` で制御します。
  - 既定は承認必須。非対話実行で承認がなければ拒否し、モデルには `Error: permission denied for tool ...` が返ります。
  - `--trace-tools` / `onToolEvent` には正規名 `mcp:server/tool` と評価済み引数が記録されます。
- **引数検証**：モデル／スクリプトから渡された引数は、`tools/list` で得た `inputSchema` に対して共通の JSON Schema 検証器（`src/schema.ts`）で検証してから承認・実行します。不正な引数はツールを実行せず、承認者にも渡さず `Error: invalid arguments ...` を返します。
- **サーバー出力は信用しない**：ツール結果はプロンプトインジェクション源になり得る外部テキストとして扱います。結果テキストは 256 KiB で切り詰めます。
- **プロセス保護**：
  - タイムアウト：起動・initialize・tools/list は 15 秒、tools/call は 30 秒（設定 `startup_timeout_ms` / `timeout_ms` で変更可）。タイムアウト時はサーバーを停止し、保留中の呼び出しを失敗させます。
  - stdout は 1 行 8 MiB（改行なしバッファも 8 MiB）を超えたら停止します。stdout に混ざった非 JSON 行は無視します。
  - サーバーからの逆方向リクエスト（sampling / elicitation / roots など）は未対応として JSON-RPC エラー `-32601` を返します。
  - stderr は末尾 8 KiB を保持し、異常終了時のエラーメッセージに添えるだけです（画面には流しません）。
  - 異常終了・タイムアウトした接続は `not running` になり、`mcp.connect(name)` で再起動できます。
- **終了時のクリーンアップ**：`interpreter.dispose()`（CLI/REPL は終了時に自動、REPL は `:reset` でも）で接続中のサーバープロセスを `child.kill()` します。プロセス終了時の `exit` フックもあります。ただし孫プロセスまでは保証しません。
- **スコープ**：v0.3 は stdio + `initialize` / `notifications/initialized` / `tools/list`（ページング対応、最大 256 ツール）/ `tools/call` のみ。resources / prompts / sampling / elicitation / Streamable HTTP / OAuth は未実装です。`inputSchema` は JSON Schema の実用的サブセットで検証し、未対応キーワードは無視します（将来は fail-closed へ寄せる余地あり）。公開名 `mcp__<server>__<tool>` の衝突は自動リネームせず、`agent(...)` 作成時にエラーで拒否します。
- **残るリスク**：
  - MCP サーバー自身のファイル・ネットワーク・環境変数アクセスは Tsumu の `--allow-*` では制限されません（別プロセス）。信頼できるサーバーだけを設定するか、コンテナ等で別途隔離してください。
  - 許可したツールでもプロンプトインジェクションで呼ばれ得ます。`--approve-tools` の範囲は最小限に。
  - 設定ファイル・起動コマンドのすり替えは実行者責任です。

## 4. モジュール（import）の境界

`import` はコード実行そのものです。モジュールのトップレベルコードは読み込み時に 1 回だけ評価され、その中の `file` / `http` / `env` / AI などは通常どおり Tsumu のケイパビリティ（`--allow-*`）に従いますが、**`import` 自体は `--allow-read` を必要としません**（エントリスクリプトの実行に含まれる言語機能として扱う）。そのため境界を次のように定めています。

- **相対パスの `.tsumu` のみ**：`import ... from "./x.tsumu"` / `"../shared/x.tsumu"`。絶対パス・URL・パッケージ名・拡張子違いは拒否します。
- **既定の境界はエントリースクリプトのディレクトリ（配下すべて）**：解決後パスを正規化＋シンボリックリンク解決して判定し、`..` でエントリーディレクトリの外へ出るインポートは拒否します。REPL / eval / stdin ではカレントディレクトリが境界です。
- **境界外は `--allow-read` で許可されたパス配下のみ**：`--allow-read=<dir>` を渡した場合、その配下の `.tsumu` はインポート可能になります（`file.read` で読める範囲と同じ）。
- **1 回だけ評価してキャッシュ**：同じ正規化パスのモジュールはプロセス（REPL では `:reset` まで）で 1 回だけ評価します。評価に失敗したモジュールはキャッシュから除かれ、再試行できます。
- **循環は検出してエラー**：`a → b → a` のような循環パスを明示します。
- **argv は全モジュール共通**：`argv`（グローバル）は全モジュールから同じ内容で参照できます。
- **残る注意**：境界内の `.tsumu` は誰でも import できます（同じディレクトリに機密の `.tsumu` を置かない）。import はモジュールのトップレベルを無条件に実行するため、信頼できないスクリプトはコンテナ等で隔離する方針は変わりません。動的 import・再エクスポート・パッケージ解決は未実装です。

## 5. CLI オプションまとめ

```
--allow-read[=paths]      --allow-write[=paths]
--allow-net[=hosts]       --allow-env[=names]       --allow-all
--approve-tools[=names]   --ask-tools[=names]       --deny-tools[=names]
--trace-tools
--mcp=<config.json>        (repeatable; opts in to spawning the listed stdio MCP servers)
```

オプションは先頭に置きます（`tsumu [options] run script.tsumu`、`tsumu run [options] script.tsumu`、`tsumu [options] eval "..."`、`tsumu [options] repl`）。
スクリプト名より後ろの引数は `argv` としてスクリプトに渡ります。

### REPL

REPL では対話プロンプトの代わりにコマンドでツールを承認します。

- `:approve <tool|all>` — このセッションでそのツールを自動承認
- `:revoke [tool|all]` — 承認を取り消す
- `:reset` — 変数・関数・承認状態をすべてリセット
- `:help`

## 6. 言語内 API

```tsumu
let helper = agent({
  tools: [add, delete_file],
  auto_tools: [add],          // 副作用のないツールだけ列挙する
  instructions: "..."
})
```

ホスト（TypeScript）から埋め込む場合：

```ts
const interp = new Interpreter({
  caps: {
    read: ["./data"],          // このディレクトリ配下のみ読み取り可
    write: ["./out"],          // ここだけ書き込み可
    net: ["api.openai.com"],   // このホストのみ通信可
    env: ["TSUMU_API_KEY"]     // この変数のみ env() で読める
  },
  toolPolicy: {
    approve: ["add"],          // 実行者の自動承認
    forceAsk: ["delete_file"], // 常に確認
    deny: [],
    approver: async (req) => confirmInYourApp(req.name, req.args),
    onToolEvent: (ev) => audit(ev)
  }
});
```

- AI 設定用の環境変数（`TSUMU_BASE_URL` / `TSUMU_API_KEY` / `OPENAI_API_KEY` / `TSUMU_MODEL`）はランタイムが内部で読みます。スクリプトから `env()` で読むには `--allow-env` が必要です。
- `agent` の設定マップに書く `base_url` / `api_key` も、通信先ホストが `--allow-net` の範囲内である必要があります。

## 7. まだ守られていないこと（重要）

v0.2 は「情報漏洩と破壊の範囲を限定する」ための最低限であり、完全なサンドボックスではありません。

- **リソース制限なし**：CPU 時間・メモリ・ループ回数・`max_steps` 以外の上限がありません。無限ループや大量確保でプロセスを落とせます。
- **ケイパビリティはプロセス全体**：ツールごとに別の権限を与えることはできません（例：「このツールは読み取り専用」は今のところツールを書かないことで表現）。
- **DNS リバインディング / IP 制限なし**：ネットワーク制限は URL のホスト名ベースです。許可したホストが内部 IP に解決される場合までは防ぎません。信頼できるホストだけを許可してください。
- **シンボリックリンクと TOCTOU**：パス検査は `realpath` で正規化しますが、検査後〜実際のファイル操作までの競合を完全には防げません。単一プロセスのスクリプト向けの防御です。
- **`stdout` / `stderr` は制限なし**：`print` で情報を出せます（秘密の読み取り自体は制限されています）。
- **プロンプトインジェクション自体は防げない**：モデルにできることを最小化するだけで、モデルが騙されて許可済みツールを悪用すること（例：`--allow-net=api.example.com` のホストへデータを送る）は防げません。`auto_tools` と許可ホストは最小限に。
- **AI に送るデータのプライバシー**：プロンプトとツール結果は AI サーバーに送信されます。
- **ネイティブ実行**：Tsumu は Node.js の上で動くインタプリタであり、OS レベルのサンドボックス（コンテナ・seccomp 等）ではありません。信頼できないコードを実行する場合は、コンテナや別ユーザーでの実行も併用してください。
- **外部からの入力**：`http` のレスポンスやファイル内容は信用できないデータとして扱ってください。`json.parse` 失敗はエラーになります。

## 8. 将来の強化

- ツール宣言ごとのケイパビリティ（`tool delete_file(path: string) @write` のような注釈）
- 実行時間・メモリ・呼び出し回数の上限と、`agent.run` のトークン/コスト上限
- リダイレクト以外のネットワーク経路（DNS、IP ピン留め、プロキシ）の制御
- MCP ツール取り込み時の権限マッピングと承認フロー、MCP resources / prompts の安全な扱い
- 監査ログの構造化出力（JSON Lines）と保存先指定
