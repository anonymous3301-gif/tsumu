# Tsumu 言語リファレンス（v0.4）

Tsumu は動的型付けのスクリプト言語です。拡張子は `.tsumu`、コメントは `//`、`#`、`/* ... */`。
文は改行または `;` で区切ります。ブロックは `{ ... }` で、1行に複数の文を書くときは `;` が必要です。

## 1. 値と型

| 型 | 表記例 | 備考 |
|---|---|---|
| `null` | `null` | 欠損値。マップにないキーを読むと `null` |
| `bool` | `true` / `false` | |
| `number` | `42`, `3.14`, `1_000`, `0x1F`, `1.5e-2` | IEEE 754 倍精度。整数と小数の区別なし |
| `string` | `"..."`, `'...'`, `"""..."""` | Unicode。インデックスはコードポイント単位 |
| `list` | `[1, "a", true]` | 可変・順序あり |
| `map` | `{name: "Tsumu", "k-2": 1}` | キーは文字列のみ。挿入順を保持 |
| `function` | `fn(...) {}`, `tool`, 組み込み関数 | クロージャ・ツールを含む |
| `agent` | `agent({...})` の戻り値 | 実体は `run` を持つマップ |

`type(x)` は `"null" | "bool" | "number" | "string" | "list" | "map" | "function"` を返します。

### 真偽値（truthiness）

**`false` と `null` だけが偽**です。`0`、`""`、`[]`、`{}` はすべて真として扱います（Ruby 寄り）。

```tsumu
print(0 or 5)      // 0
print(null or 5)   // 5
print(bool(""))    // true
```

### 等価性

`==` / `!=` はリスト・マップも再帰的に比較します（構造的等価性）。関数は同一参照のときだけ等しいです。

## 2. 変数とスコープ

```tsumu
let x = 10        // 宣言（同じスコープでの再宣言は上書き）
x = 20            // 代入（既存の束縛のみ。未宣言への代入はエラー）
x += 5            // 複合代入: += -= *= /= %=
```

- 未宣言の変数への代入はエラーになります（`let` で宣言が必要）。
- `if` / `while` / `for` / `try` のブロック、関数呼び出しは新しいスコープを作ります。
- `for` のループ変数はイテレーションごとに新しい束縛になるため、クロージャに安全に捕捉されます。
- 関数はレキシカルクロージャです。

## 3. 演算子

低い優先順位から高い順：

| 優先順位 | 演算子 | 結合性 | 説明 |
|---|---|---|---|
| 1 | `=`, `+=`, `-=`, `*=`, `/=`, `%=` | 右 | 代入。左辺は変数・`a[i]`・`a.key` |
| 2 | `??` | 左 | 左が `null` のときだけ右を返す（`false` は保持） |
| 3 | `or`, `\|\|` | 左 | 短絡論理和。真なら左の値、偽なら右の値 |
| 4 | `and`, `&&` | 左 | 短絡論理積。偽なら左の値、真なら右の値 |
| 5 | `\|>` | 左 | パイプライン（右辺は関数呼び出し・変数・メンバ式） |
| 6 | `==`, `!=` | 左 | 等価・非等価 |
| 7 | `<`, `<=`, `>`, `>=`, `in` | 左 | 比較（数値同士または文字列同士）、包含 |
| 8 | `+`, `-` | 左 | 加算・文字列連結・リスト連結／減算 |
| 9 | `*`, `/`, `%` | 左 | 乗算・除算・剰余 |
| 10 | 単項 `-`, `+` | — | 数値の符号 |
| 11 | `**` | 右 | 累乗（`2 ** 3 ** 2 == 512`、`-2 ** 2 == -4`） |
| 12 | `(...)`, `a[i]`, `a.key` | 左 | 呼び出し・インデックス・メンバ |

単項の `not` / `!` は `and` より強く、比較やパイプラインより弱い位置にあります（Python 風）：

```tsumu
print(not null)             // true
print(!0)                   // false
print(not 1 == 2)           // true   （not (1 == 2)）
print(not true and false)   // false  （(not true) and false）
print(not [1, 2, 3] |> len() > 2) // false  （not (([1, 2, 3] |> len()) > 2)）
```

### 各演算子の詳細

- `+`：数値＋数値、文字列＋文字列、リスト＋リストのみ。**暗黙の型変換はしません**（`1 + "a"` はエラー。ヒントに `str(...)` を表示）。
- `-`, `*`, `/`, `%`, `**`：数値のみ。`/` は常に小数（`7 / 2 == 3.5`）。0除算はランタイムエラー。`%` は数学的剰余（`-7 % 3 == 2`）。
- 比較 `< > <= >=`：数値同士、または文字列同士（辞書順）。
- `in`：`x in list`（構造的等価で探索）、`部分文字列 in 文字列`、`"key" in map`。
- `??`：左辺が `null` でなければ左辺を返す。右辺は左辺が `null` のときだけ評価。
- `and` / `or`：ショートサーキットし、**オペランドの値そのもの**を返す（`false and (1/0)` は評価されず `false`）。
- `|>`：`x |> f(a)` は `f(x, a)` と同じ。`|>` の右辺には「関数呼び出し・変数・メンバ式」だけを書けます。
  `x |> f() + 1` は `(x |> f()) + 1`、`a + b |> f()` は `(a + b) |> f()` と解釈されます。

```tsumu
print(2 in [1, 2, 3])          // true
print("ell" in "hello")        // true
print("a" in {a: 1})           // true
print(range(4) |> len() > 2)   // true
```

### 改行と継続

改行の**前後に二項演算子や `|>` がある場合**は式が継続します。メソッド/インデックス/呼び出しの `(` `[` `.` は同じ行に書く必要があります（改行を挟むと新しい文とみなされます）。

```tsumu
let total = range(1, 11)
  |> filter(fn(n) => n % 2 == 0)
  |> map(fn(n) => n * n)
  |> sum()
```

## 4. 文字列

3 種類の文字列リテラルがあります。

| 記法 | 補間 `{式}` | 複数行 | 備考 |
|---|---|---|---|
| `"..."` | あり | 不可 | エスケープあり |
| `'...'` | **なし** | 不可 | エスケープあり。JSON や `{` を含む文字列に便利 |
| `"""..."""` | あり | 可 | 開き直後の改行 1 つは除去 |

エスケープ：`\n` `\t` `\r` `\0` `\\` `\"` `\'` `\{` `\}` `\uXXXX` `\u{...}`。未知のエスケープは構文エラーです。

```tsumu
let name = "世界"
print("Hello, {name}! {1 + 2}")      // Hello, 世界! 3
print('single {not interpolated}')   // single {not interpolated}
print("escaped \{braces\}")          // escaped {braces}
print("literal braces: \{a\}")       // literal braces: {a}
print('no interpolation: {a}')       // no interpolation: {a}
// JSON など { } を含む文字列はシングルクォートが便利（補間されない）:
let data = json.parse('{"lang": "Tsumu"}')
```

補間 `{ ... }` の中には任意の式を書けます（マップリテラルも可）：

```tsumu
print("obj { {a: 1}.a }")                      // obj 1
print("nested {"inner {1 + 1}"} end")          // nested inner 2 end
```

文字列の操作：

- インデックスは **Unicode コードポイント単位**（`"😀a".length == 2`、`"😀a"[0] == "😀"`）。負のインデックスは末尾から。
- 文字列は不変。`s[0] = "z"` はエラー。
- メソッド：`length`, `split(sep?)`, `trim()`, `upper()`, `lower()`, `contains(s)`, `starts_with(s)`, `ends_with(s)`, `replace(from, to)`, `slice(start?, end?)`, `index_of(s)`, `repeat(n)`, `chars()`, `lines()`
  - `split()`（引数なし）は空白区切り、`split("")` は文字ごと。`replace` は全置換（`from` は空不可）。
  - `slice(start, end)` は Python 風の負インデックス対応、`end` は排他的。

## 5. リストとマップ

### リスト

```tsumu
let xs = [1, 2, 3]
xs.push(4)
print(xs[-1], xs.length)      // 4 4
xs[0] = 10
print(xs.slice(1, 3))         // [2, 3]
```

- インデックスは整数（負可）。範囲外はエラー（ヒントに有効範囲）。`xs.length` への代入は不可（`xs[xs.length] = v` はエラーで `push` を案内）。
- リスト同士の `+` は新しい連結リストを返します。
- メソッド：`length`, `map(f)`, `filter(f)`, `reduce(init, f)`, `join(sep?)`, `push(v)`（破壊的）, `pop()`（破壊的）, `slice(start?, end?)`, `sort(cmp?)`（新しいリスト）, `reverse()`（新しいリスト）, `contains(x)`, `index_of(x)`
  - `map` / `filter` のコールバックは引数 1 個（`fn(x) => ...`）。`reduce` は `fn(acc, item) => ...`。
  - `sort()` は数値リストか文字列リストのみ。混在時はコンパレータ `fn(a, b) => 数値`（負なら a が先）を渡す。安定ソート。
  - `sort` や `map` などのコールバックは非同期処理を含んでいても構いません。

### マップ

```tsumu
let m = {name: "Tsumu", tags: ["ai", "lang"], "k-2": true}
print(m.name, m["k-2"], m.missing)   // Tsumu true null
m.version = 0.1
m["x y"] = 10
```

- キーは識別子または文字列リテラル（補間なし）。`{a: 1}` と `{"a": 1}` は同じ。数値キーは不可（引用符で囲む）。
- 存在しないキーの読み取りは `null`（エラーにはしない）。代入すると新規追加。
- `m.length` はキー数。ただし同名のキーが own property として優先されます。
- メソッド：`keys()`, `values()`, `entries()`（`[key, value]` のリスト）, `get(key, default?)`, `has(key)`, `merge(other)`（新しいマップ；重複キーは `other` 優先）
- `for k in m` はキー、`for k, v in m` はキーと値。`for i, v in list` はインデックスと値、`for i, ch in "abc"` はインデックスと文字。

### 配列・反復のまとめ

| 対象 | `for x in ...`（1変数） | `for a, b in ...`（2変数） |
|---|---|---|
| リスト | 要素 | インデックス, 要素 |
| 文字列 | 1文字 | インデックス, 文字 |
| マップ | キー | キー, 値 |
| その他 | ランタイムエラー | 同左 |

## 6. 制御構文

```tsumu
if cond { ... } else if cond2 { ... } else { ... }

while cond {
  if skip { continue }
  if done { break }
}

for item in items { ... }
for i, item in items { ... }

fn f(x) {
  if x < 0 { return 0 }
  return x
}

try {
  error("something")
} catch e {
  print(e.message)
}

throw {code: 42}     // 任意の値を投げられる
```

- `if` は文（式ではありません）。三項演算子 `?:` もありません。
- `return` は関数内のみ、`break` / `continue` はループ直下のみ有効。関数をまたいだ `break` はエラーになります。
- 関数は最後まで実行されると `null` を返します。ブロック本体では `return` を明示します。
- `try` は `catch` 必須、`finally` は未実装。`catch e` の `e` は省略可能。
  - `throw 値` を捕捉した場合、`e` はその値そのもの。
  - ランタイムエラーを捕捉した場合、`e` は `{name: "RuntimeError", message: "..."}` のマップ。
- 再帰の深さ上限は 500 呼び出し（超えるとランタイムエラー）。

## 7. 関数

```tsumu
fn add(a, b) {
  return a + b
}

let double = fn(x) => x * 2          // 式本体の匿名関数
let sub = fn(a, b) { return a - b }  // ブロック本体の匿名関数
let fact = fn fact(n) {              // 名前付き関数式（再帰用）
  if n <= 1 { return 1 }
  return n * fact(n - 1)
}
```

- 引数の個数は完全一致が必要（既定値・可変長引数は未実装）。不足・過剰時は不足引数名付きのエラー。
- 引数には型注釈を書けます：`fn f(x: number, name: string) { ... }`。`fn` では**ドキュメント用として無視**され、`tool` では JSON Schema 生成に使われます。指定できる型：`string` `number` `bool`（`boolean`） `list`（`array`） `map`（`object`） `any`。
- 関数値の `.name` は名前（無名なら `<anonymous>`。`let f = fn() {}` のように代入された場合は変数名が推論されます）。
- すべての評価は非同期です。`await`sleep 相当の待機は組み込みの `sleep(ms)` や HTTP / AI 呼び出しが行います。

## 8. パイプラインと組み込み関数

`パイプライン` は第 1 引数に左辺を差し込みます。グローバル関数はすべて第 1 引数が対象データです。

```tsumu
let result = range(1, 7)
  |> filter(fn(n) => n % 2 == 0)
  |> map(fn(n) => n * n)
  |> sum()                 // 56

let text = "  Hello, Tsumu  " |> trim() |> lower() |> replace(",", "!")
print("one two  three" |> split() |> map(upper) |> join("|"))  // ONE|TWO|THREE
```

### グローバル関数一覧

- 基本：`print(...)`, `str(x)`, `repr(x)`, `num(x)`, `int(x)`, `bool(x)`, `type(x)`, `len(x)`, `list(x)`, `range(stop)`, `range(start, stop, step?)`, `error(msg)`, `sleep(ms)`, `env(name, default?)`
  - `print` は引数をスペース区切りで表示し改行。`str` は表示用文字列、`repr` は文字列を引用符付きで表現。
  - `num` は数値・文字列・真偽値から数値へ（`"42"` → 42、`true` → 1）。`int` は小数点以下を切り捨て。`bool` は truthiness。
  - `list(x)` は文字列→文字リスト、マップ→`[k, v]` リスト、リスト→コピー。
- リスト系：`map(list, f)`, `filter(list, f)`, `reduce(list, init, f)`, `sum(list)`, `join(list, sep?)`, `sort(list, cmp?)`, `reverse(list)`, `push(list, v)`, `pop(list)`, `slice(x, start?, end?)`, `contains(container, x)`, `index_of(container, x)`
- 文字列系：`split(s, sep?)`, `trim(s)`, `upper(s)`, `lower(s)`, `starts_with(s, prefix)`, `ends_with(s, suffix)`, `replace(s, from, to)`, `repeat(s, n)`, `chars(s)`, `lines(s)`
- マップ系：`keys(m)`, `values(m)`, `entries(m)`, `get(m, key, default?)`, `has(m, key)`, `merge(a, b)`
- 数値系：`abs`, `floor`, `ceil`, `round`, `sqrt`, `min(...)`, `max(...)`, `pow(a, b)`（`min` / `max` は単一のリスト引数も可）

### モジュール（マップ）

**`json`**
- `json.parse(text)` → 値（オブジェクトはマップ）。不正な JSON はエラー。
- `json.stringify(value, indent?)` → 文字列。`indent` は 0〜10。関数は変換不可。

**`math`**
- `math.abs`, `floor`, `ceil`, `round`, `trunc`, `sqrt`, `log`, `log10`, `log2`, `exp`, `sin`, `cos`, `tan`, `pow`, `min`, `max`, `random()`, 定数 `pi`, `e`
- 非有限・NaN になる計算はエラー。

**`http`**（非同期・タイムアウト 60 秒・**`--allow-net` が必要**）
- `http.get(url, headers?)` → レスポンス本文（文字列）
- `http.post(url, body, headers?)` → レスポンス本文。`body` が文字列ならそのまま、マップ/リストなら JSON 化して `content-type: application/json` を設定（未指定時）。
- 2xx 以外はステータスと本文先頭付きのエラー。`headers` は文字列のマップ。
- リダイレクト（301/302/303/307/308）は最大 5 回まで手動で追跡し、**1 ホップごとに宛先ホストが `--allow-net` の範囲内か検査** します。POST の 301/302/303 は GET に変換します。クロスオリジンのリダイレクトでは `Authorization` / `Cookie` / `Proxy-Authorization` ヘッダーを除去します。

**`file`**（同期・Node の fs・**`--allow-read` / `--allow-write` が必要**）
- `file.read(path)`, `file.write(path, content)`, `file.exists(path)`。相対パスはプロセスのカレントディレクトリ基準。
- `read` / `exists` は read 権限、`write` は write 権限を要求します。許可範囲外は `Permission denied: ...`。

**`env`**（**`--allow-env` が必要**）
- `env(name, default?)` → 環境変数。未設定でデフォルト省略時はエラー。許可されていない変数名は `Permission denied`。
- 組み込みの `argv` リスト：`tsumu run script.tsumu a b` のとき `argv == ["a", "b"]`。

## 9. ツールと AI

### `tool` 宣言

```tsumu
tool add(a: number, b: number) {
  "Add two numbers and return the sum."   // 先頭の文字列リテラル文が説明になる（文としては実行されない）
  return a + b
}

print(add(2, 3))   // 5（普通の関数としても呼べる）
print(add.name)    // add
```

- `tool` は通常の関数と同じように呼び出せます（Tsumu コードから直接呼ぶ場合は引数の型チェックをしません）。型注釈は JSON Schema 生成と、**エージェントがモデルから受け取った引数の実行時検証** に使われます。
- スキーマの型対応：`string → "string"`, `number → "number"`, `bool → "boolean"`, `list → {"type":"array","items":{}}`, `map → "object"`, `any`・未指定 → `{}`。
- `agent` の `tools` に渡せるのは `tool` で宣言した関数だけです（`fn` はエラー）。

### `agent(config)` と `agent.run`

```tsumu
let helper = agent({
  instructions: "You are a concise assistant. Use tools when needed.",  // system でも可
  tools: [add],
  auto_tools: [add],               // 承認なしで実行してよいツール（関数を直接書く）
  max_steps: 6,                    // 1〜64、既定 8
  model: "gpt-4o-mini",            // 省略時は環境変数 → 既定値
  base_url: "https://api.openai.com/v1",
  api_key: "sk-...",
  temperature: 0.2,
  max_tokens: 512
})

print(helper.run("What is 2 + 3?"))
print(helper.run("What is 10 + 20?", { temperature: 0 }))  // 第 2 引数で一部オプションを上書き可
print(helper.tools)   // 登録したツール関数のリスト
```

- 返り値は `run` と `tools` を持つマップ。設定の誤り（`tools` が `tool` でない、`max_steps` の範囲外、`auto_tools` に `tools` 外の関数や `fn` が入っているなど）は `agent(...)` の時点でエラーになります。
- `run(input)` は毎回ステートレス（会話履歴は保持しません）。`input` は文字列。通信先ホストが `--allow-net` の範囲内でなければなりません。
- `auto_tools` に書けるのは、そのエージェントの `tools` に含まれる `tool` 関数だけです（名前の文字列ではなく関数値）。
- ループ：chat completions を呼ぶ → `tool_calls` があれば **承認判定** → 承認されたツールを実行し `role: "tool"` で結果を追加 → 最終回答（`tool_calls` なし）の本文を返す。
- ツール実行時の挙動：
  - **引数検証**：モデルが渡した引数は `tool` の型注釈に照らして検証し、欠落や型違い（例：`a: number` に `"2"`）はツールを実行せず `Error: invalid arguments for tool 'add': argument 'a' must be number, got string.` をモデルに返す（モデルは修正して再試行できる）。`any`・未指定の型は任意の JSON 値を受け付ける（欠落はエラーのまま）。
  - 引数は JSON オブジェクトから引数名で取り出し、位置引数として呼び出し。余分な引数は無視。
  - **承認**：`auto_tools` にあるツールは自動許可。それ以外は実行者ポリシー（`--approve-tools` など）か承認者（対話確認 / ホスト）が必要で、なければ拒否。拒否は `Error: permission denied for tool 'name': <理由>.` としてモデルに返る。
  - ツールが文字列を返したらそのまま、それ以外は JSON 化してモデルに返す。
  - ツール内 Runtime エラー（`error(...)` や 0 除算、権限エラーなど）は `Error: <message>` としてモデルに返す。
  - 未知のツール名・不正な JSON 引数も `Error: ...` としてモデルに返す。
  - `max_steps` 回を超えて最終回答が出ない場合はランタイムエラー。

### `ai.ask` / `ai.chat`

```tsumu
let a = ai.ask("東京の人口は？", {
  system: "You are a helpful assistant.",
  model: "gpt-4o-mini",
  base_url: "...",
  api_key: "...",
  temperature: 0.7,
  max_tokens: 512
})

let b = ai.chat([
  {role: "system", content: "You are concise."},
  {role: "user", content: "Hello"},
  {role: "assistant", content: "Hi!"},
  {role: "user", content: "Explain Tsumu."}
], { model: "..." })
```

- `ai.ask` は user メッセージ 1 つ（`system` 指定時は先頭に system を追加）。`ai.chat` は role/content のマップのリスト。
- どちらも assistant の本文テキストを文字列で返します。`opts` の `system` は `ai.chat` にも前置されます。
- 送信先ホストが `--allow-net` の範囲内でなければ `Permission denied`。AI 呼び出しはリダイレクトを追跡せず、3xx はエラーになります（`base_url` を最終 URL に設定してください）。

### 接続設定の解決順

| 項目 | 優先順位 |
|---|---|
| base URL | options の `base_url` → `TSUMU_BASE_URL` →（API キーがあれば）`https://api.openai.com/v1` → `http://localhost:11434/v1` |
| API key | options の `api_key` → `TSUMU_API_KEY` → `OPENAI_API_KEY` →（ローカル接続なら空でよい） |
| model | options の `model` → `TSUMU_MODEL` →（ローカルなら `llama3.2`、それ以外は `gpt-4o-mini`） |

- 「ローカル」はホストが `localhost` / `127.0.0.1` / `[::1]` の場合、または API キーも base URL も未指定の場合。
- 外部の base URL を指定してキーがない場合は「No API key is configured for AI calls.」エラー。
- リクエストは `POST <base_url>/chat/completions`（タイムアウト 120 秒）。HTTP エラーは API のエラーメッセージと、401/403・404・429 向けのヒント付きで報告されます。

## 10. MCP（Model Context Protocol）

stdio トランスポートの MCP クライアントを内蔵しています。v0.3 のスコープは `initialize` / `notifications/initialized` / `tools/list`（ページング対応）/ `tools/call` のみです（resources / prompts / sampling / elicitation / Streamable HTTP / OAuth は未対応）。

### 設定（実行者によるオプトイン）

`--mcp=<config.json>`（複数回指定可）で、起動を許可するサーバーを定義します。設定に書かれていても、**スクリプトが `mcp.connect(name)` を呼ぶまで起動されません**。

```json
{
  "servers": {
    "math": {
      "command": "node",
      "args": ["examples/mcp_math_server.mjs"],
      "env": { "OPTIONAL": "value" },
      "cwd": ".",
      "timeout_ms": 30000,
      "startup_timeout_ms": 15000,
      "inherit_env": false
    }
  }
}
```

- サーバー名は英数字・`_`・`-`。`command` はシェル経由せず直接起動します。
- 子プロセスには `PATH` など起動に必要な最小限の環境変数と設定の `env` だけを渡します（`TSUMU_API_KEY` などは渡されません）。全継承は `inherit_env: true` を明示した場合のみ。
- スクリプトはサーバー名を参照できるだけで、コマンドや引数は指定できません。

### 言語 API

```tsumu
print(mcp.servers())               // 設定済みサーバー名のリスト（起動はしない）

let math = mcp.connect("math")     // 起動 + initialize + tools/list
print(math.server, math.tools.map(fn(t) => t.name))
print(math.call("add", {a: 2, b: 3}))   // 検証 → 承認 → tools/call → 文字列結果

mcp.disconnect("math")             // プロセス停止
```

- `mcp.connect` の戻り値は `.server`・`.tools`（`{name, description, input_schema}` のリスト）・`.call(tool, args?)` を持つハンドル。引数は `inputSchema` で検証され、不正なら承認者を呼ばずエラー。`isError: true` の結果や JSON-RPC エラーはランタイムエラーになります。
- エージェントから使う場合：

```tsumu
let math = mcp.connect("math")
let helper = agent({
  instructions: "Use the MCP tools for every calculation.",
  mcp: [math],          // このサーバーの全ツールをモデルに公開
  max_steps: 6
})
print(helper.run("What is 123 * 456?"))
```

- モデルに見える関数名は `mcp__<server>__<tool>`（サニタイズ・60 文字以内）。ポリシー・監査上の正規名は `mcp:<server>/<tool>` です。サニタイズ後の名前が Tsumu の `tool` や他の MCP ツールと衝突する場合は、自動リネームせず `agent(...)` の時点でエラーにします。
- ツール引数は `inputSchema` で検証してから承認へ進みます。不正な引数は承認者を呼ばず `Error: invalid arguments for tool ...` をモデルに返します。
- **承認**：MCP ツールは `auto_tools` では自動承認されません。実行者が `--approve-tools=mcp:math/add`（値なし `--approve-tools` は全ツール）、`--ask-tools` / `--deny-tools`、対話プロンプト、REPL の `:approve mcp:math/add`、ホストの `approver` で制御します。既定は承認必須です。
- **保護**：タイムアウト（起動・initialize・tools/list 15 秒、tools/call 30 秒）、stdout 行 8 MiB 上限、結果テキスト 256 KiB 上限（超過分は切り詰め）、stderr 末尾の保持（異常終了時のエラーに添付）。接続が死んだ場合は `mcp.connect(name)` で再接続します。
- **注意**：MCP サーバーは Tsumu の `--allow-*` の外で動く別プロセスです。信頼できるサーバーだけを設定してください（`SECURITY.md` 参照）。

## 11. セキュリティと権限（概要）

**既定はすべて拒否** です。ファイル・ネットワーク・環境変数・AI 通信は、明示的に許可した範囲だけ使えます。

| 機能 | 必要な許可（CLI） | 値の例 |
|---|---|---|
| `file.read` / `file.exists` | `--allow-read[=paths]` | `--allow-read=./data,./config.json` |
| `file.write` | `--allow-write[=paths]` | `--allow-write=./out` |
| `http.*` / `ai.*` / `agent.run` | `--allow-net[=hosts]` | `--allow-net=api.openai.com,localhost:11434` |
| `env()` | `--allow-env[=names]` | `--allow-env=TSUMU_API_KEY` |
| 上記すべて | `--allow-all` | — |

- 値なし（`--allow-read` など）はそのカテゴリを無制限に許可します。
- パスは正規化・シンボリックリンク解決のうえで「許可パス自身またはその配下」かを判定します。`..` による脱出は拒否されます。
- ネットワークの値は `host`、`host:port`、`*.example.com`、URL（ホスト部分を使用）。HTTP リダイレクトは 1 ホップごとに検査されます。
- 拒否は `Permission denied: ...` という通常のランタイムエラー（ヒントに必要なフラグを表示）なので、`try/catch` で捕捉することもできます。

**ツール承認**（エージェントのツール呼び出し）

- `agent` の `auto_tools` にないツールは自動実行されません。
- 判定順序：実行者ポリシーの `--deny-tools` → `--ask-tools` → 実行者の `--approve-tools` / スクリプトの `auto_tools` → 承認者（対話 TTY なら `[y/N]` プロンプト、ホスト埋め込みなら `toolPolicy.approver`）→ 拒否。
- 非対話実行で承認者がいなければ拒否され、モデルに `Error: permission denied ...` が返ります。
- `--trace-tools` で全判定を stderr に記録できます。REPL では `:approve <tool|all>` / `:revoke` でセッション承認を操作します。
- ホスト（TypeScript）からは `new Interpreter({ caps: {...}, toolPolicy: { approve, forceAsk, deny, approver, onToolEvent }, mcpServers: {...} })` で制御できます。

脅威モデル・MCP サーバーの扱い・残っている制限（リソース上限なし、DNS リバインディング、ツール別ケイパビリティ未対応など）は **[SECURITY.md](SECURITY.md)** を参照してください。

## 12. エラーと診断

構文エラー・ランタイムエラーは、ファイル名・行・列・該当行・キャレット・ヒント・（あれば）スタックトレース付きで表示されます。

```
runtime error: Division by zero.
  --> examples/bad.tsumu:2:12
   |
 2 |   return 1 / 0
   |            ^
  = hint: Check that the right-hand side is not 0.
  stack trace:
    at inner (examples/bad.tsumu:5:10)
    at outer (examples/bad.tsumu:7:1)
```

- 未定義変数・メンバ名の typo には `Did you mean ...?` を表示（編集距離 2 以内）。
- 主な実行時エラー：未定義変数、未宣言への代入、非関数呼び出し、引数個数不一致、型不一致、範囲外インデックス、未対応操作、深い再帰、**権限エラー（`Permission denied`）**、HTTP/AI/JSON エラー。
- `throw 値` は未捕捉なら `Uncaught error: <表示>` のランタイムエラーになります。

## 13. 制限・未実装（v0.4）

- パッケージマネージャ、クラス、構造体、列挙型、再エクスポート（`export { x } from`）、デフォルトエクスポート、動的 `import()`、パッケージ/URL インポート
- インポートした束縛は値のコピー（ライブバインディングではない）
- 静的型検査（型注釈は `tool` のスキーマ生成とエージェント実行時の引数検証用。Tsumu コード内の呼び出しやネストした構造の深い検証はしない）
- デフォルト引数、可変長引数、スプレッド、`finally`、`?.`、三項演算子、`match`、ビット演算、正規表現
- サンドボックスの限界：CPU・メモリ・コスト上限なし、DNS リバインディング/IP 制限なし、ケイパビリティはプロセス全体でツール別には分けられない（`SECURITY.md` 参照）。信頼できないコードはコンテナ等も併用してください
- MCP：v0.3 は stdio + tools のみ（initialize / tools/list / tools/call）。resources / prompts / sampling / elicitation / Streamable HTTP / OAuth、進捗通知・キャンセル、サーバー別サンドボックスは未対応。MCP サーバーは Tsumu のケイパビリティ外の別プロセス（`SECURITY.md` 参照）
- AI ストリーミング、リトライ設定、構造化出力、キャンセル、会話履歴の自動保持、ツール呼び出しの並列実行、トレース/評価基盤
- 実 LLM での e2e は `tests/e2e-real.ts` に用意（このリポジトリの開発環境では未実行）
- JS/TS・WASM への変換、ネイティブコンパイル、バイトコード VM
- `let` の再宣言は上書きとして許容（同じスコープでもエラーにしません）
- 文頭の `-3` などは前の行の式の継続（`-` 二項演算子）と解釈される場合があります。式の先頭に `-` を置く場合は括弧で囲むか前の行を `;` で終えてください。

## 14. モジュール（import / export）

複数ファイルへ分割できます。**エクスポートは明示**（`export let` / `export fn` / `export tool`）、インポートは名前付きか名前空間の 2 形態です。`import` / `export` はモジュールのトップレベルにのみ書けます。

```tsumu
// math.tsumu
export let pi = 3.14
export fn add(a, b) {
  return a + b
}
export tool greet(name: string) {
  "Greet someone."
  return "hi " + name
}
fn private_helper() { return 1 }   // エクスポートされない

// main.tsumu
import { add, pi as PI, greet } from "./math.tsumu"
import * as math from "./math.tsumu"

print(PI, add(2, 3), math.add(10, 20))   // 3.14 5 30
print(greet("Aki"))                       // hi Aki
```

- パスは**相対パス**（`./` または `../` で始まる）かつ **`.tsumu` 拡張子必須**。インポートする側のファイルのディレクトリ基準で解決します（REPL / eval / stdin ではカレントディレクトリ基準）。
- `as` で別名を付けられます：`import { add as plus } from "./math.tsumu"`、`import * as math from "./math.tsumu"`。
- **名前空間インポート**の値はエクスポートを写したマップです（`math.add(...)`, `math.pi`）。
- **評価は 1 回だけ**：各モジュールは最初に import されたときにトップレベルが評価され、結果がキャッシュされます。同じモジュールを複数回・複数ファイルから import しても副作用は 1 回です。REPL でもキャッシュは保持され、`:reset` で消えます。
- **循環はエラー**：`a → b → a` のような循環は `Circular import detected: a.tsumu -> b.tsumu -> a.tsumu.` のように検出します。
- **エラー表示**：インポート先のファイルで発生した構文エラー・実行時エラーは、そのファイルのコードフレームと
  `imported from main.tsumu:1:1 ("./math.tsumu")` のようなインポート連鎖を表示します。スタックトレースのフレームも各呼び出し位置のファイル名を表示します。
- **インポートした束縛はコピー**：`import { x }` は読み込み時点の値のコピーです。元モジュールで後から `x` を再代入してもインポート側の値は変わりません（最新値は関数経由で取得する。例：`export fn get_count() { return count }`）。再代入は元モジュール内からのみ行えます。
- **名前の衝突**：同じ import 文内の重複したローカル名、またはモジュール内の既存のトップレベル束縛と同名のインポートはエラーになります（`as` で改名）。存在しないエクスポートを import した場合もエラー（利用可能なエクスポート一覧をヒント表示）。REPL（グローバル）では再インポートで上書きできます。
- **境界（セキュリティ）**：import できるのは**エントリースクリプトのディレクトリ配下**（`..` で外へ出るものは拒否）と、`--allow-read` で許可されたパス配下のみです。REPL / eval / stdin ではカレントディレクトリが境界。import 自体は `--allow-read` 不要ですが、モジュール内の `file.read` などは通常どおり許可が必要です。詳細は [SECURITY.md](SECURITY.md)。
- **argv**：`argv` は全モジュールで共通です。
- **エクスポートされていない宣言**は import できません（`Module "./x.tsumu" does not export 'name'.`）。
- 未対応：再エクスポート `export { x } from`、デフォルトエクスポート、動的 `import()`、パッケージ/URL からのインポート。

## 15. クイックリファレンス

```tsumu
// 変数・関数
let x = 1; x += 2
fn f(a, b) { return a + b }
let g = fn(x) => x * 2
let h = fn fact(n) { if n <= 1 { return 1 }; return n * fact(n - 1) }

// 制御
if c { ... } else if c2 { ... } else { ... }
while c { ... }
for x in list { ... }
for i, x in list { ... }
for k, v in map { ... }
try { ... } catch e { ... }
throw value

// データ
let xs = [1, 2, 3]
let m = {name: "Tsumu", nested: {ok: true}}
m.name; m["name"]; xs[-1]

// パイプライン
xs |> filter(fn(v) => v > 1) |> map(fn(v) => v * 2) |> sum()

// ツール・AI
tool add(a: number, b: number) { "desc"; return a + b }
let helper = agent({instructions: "...", tools: [add]})
print(helper.run("..."))
print(ai.ask("..."))
```
