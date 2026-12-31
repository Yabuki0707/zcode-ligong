<div align="center">

```text
  ______              __        __    _                              
 /_  __/ _______ ____/ /__     / /   (_)____ ____  ____  ____ _      
  / /   / ___/ / __ / / _ \   / /   / / __ `/ __ \/ __ \/ __ `/      
 / /___/ /__/ / /_/ / /  __/ / /___/ / /_/ / /_/ / / / / /_/ /       
/_____/\___/_/\__,_/_/\___/ /_____/_/\__, /\____/_/ /_/\__, /        
                                    /____/            /____/         
```

# Zcode力工 (`zcode-ligong`)

**ローカルの ZCode を、セッション分離・権限制御・履歴監査に対応したヘッドレス CLI として呼び出すためのラッパーです。**

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-f97316?style=for-the-badge)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?style=for-the-badge&logo=node.js&logoColor=white)](package.json)
[![Zero Runtime Deps](https://img.shields.io/badge/deps-0_runtime-0ea5e9?style=for-the-badge)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=for-the-badge)](#クイックスタート)
[![Audit](https://img.shields.io/badge/Audit-Thinking%20%2B%20Tools-a855f7?style=for-the-badge)](#思考過程とツール呼び出しの監査)

[**简体中文**](README.md) · [**English**](README.en.md) · [**日本語**](README.ja.md) · [**Español**](README.es.md)

</div>

---

## 解決する課題

すでに ZCode がインストール済みでログインも完了している環境から、別のエージェントやスクリプト・CI にタスクを任せようとすると、いくつかの実用上の障壁に当たります。

1. **デスクトップ UI の自動操作は不安定です。** 自動化では、`pi -p` / `claude -p` / `codex exec` のように 1 コマンドで JSON や JSONL を取得できる方が扱いやすいです。
2. **同梱の `zcode.cjs -p` を直接実行すると失敗しやすいです。** 環境変数不足で設定が見つからず、既定プロバイダが意図しないものになったり、`--model` を指定できなかったりします。
3. **無人実行には安全境界が必要です。** リポジトリ内の `zcode.json` が意図しない MCP サーバーを起動する恐れがあり、並列実行では DB ロックやレート制限も起きやすくなります。
4. **実行内容の確認がしにくいです。** メインの ZCode デスクトップ版 DB をロックせず、思考内容やツール呼び出し・引数を後から確認したい場面が多くあります。

`zcode-ligong` は ZCode 本体を変更せず、プロキシも使わず、ランタイム依存もゼロのまま、ローカルのログイン情報と設定を再利用します。セッション DB は既定で `~/.zcode-ligong/db/` に分離し、権限制御・上限停止・マスク済みログ保存を提供します。

---

## 一目で分かる比較

| 項目 | GUI 自動化 | 素の `zcode.cjs -p` | **`zcode-ligong`** |
| --- | :---: | :---: | :---: |
| ヘッドレス（フォーカスを奪わない） | ❌ | ✅ | **✅** |
| ZCode 本体を一切変更しない | ✅ | ✅ | **✅** |
| デスクトップのタスク一覧を汚さない | ❌ | ✅ | **✅** |
| セッション DB をデフォルト分離 | ❌ | ❌ | **✅** |
| モデルと推論レベルを明示 (`#max`) | ❌ | ❌ | **✅** |
| ストリーミング JSONL（`pi` 互換スタイル） | ❌ | ❌ | **✅** |
| 思考過程・ツール呼び出しの監査ログ | ❌ | ❌ | **✅** |
| プロジェクト設定 fail-closed 防御 | ❌ | ❌ | **✅** |
| 並列制御ロック（レート制限対策） | ❌ | ❌ | **✅** |
| ランタイム npm 依存 | — | — | **0 個** |

### オーバーヘッドと速度の実測

**ランタイム依存ゼロ・同類最速 CLI 起動**：`william0wang/zcode-acp` より CLI 起動が **1.3×**、`openclaw/acpx` より **5.5×**、素の `zcode.cjs` より **14.9×** 高速；ACP 初期化も `zcode-acp` より **5.2×** 速く、メモリは **74% 少ない**結果です。

| プロジェクト | 本番依存 | CLI 起動 (`--help`) | ACP 初期化 / メモリ |
| --- | :---: | :---: | :---: |
| **`zcode-ligong`** | **0** | **151 ms** | **201 ms / 49.9 MB** |
| `william0wang/zcode-acp` (128★) | 16 パッケージ / 10.9 MB | 197 ms (1.3× 遅い)\* | 1,043 ms (5.2× 遅い) / 190.8 MB (3.8×) |
| `openclaw/acpx` (3,596★) | 76 パッケージ / 36.7 MB | 830 ms (5.5× 遅い) | —（クライアント専用） |
| `zcode.cjs`（本体 `0.18.4`） | 0 | 2,252 ms (14.9× 遅い) | — |

<sub>\* `zcode-acp --help` は早期終了パスです。ACP サーバー起動時は全依存を読み込みます。`trace list` (167 ms) / `jobs list` (170 ms) / `config path` (179 ms) も 197 ms を下回ります。</sub>

詳細（Python 実装との比較、Windows 互換性、Rust 切替しきい値）は **[docs/benchmarks.md](docs/benchmarks.md)** を参照してください。

---

## クイックスタート

```bash
git clone https://github.com/Yabuki0707/zcode-ligong.git zcode-ligong
cd zcode-ligong
npm link

zcode-ligong doctor
zcode-ligong models
```

```bash
# デフォルトは読み取り専用の plan モード
zcode-ligong -p "src/ 配下の各モジュールの役割を 5 行でまとめて"

# 他のエージェントやオーケストレーター向け JSONL ストリーム
zcode-ligong -p "src/policy.mjs の境界値バグを探して" --output jsonl

# git diff をそのまま reviewer プロファイルに流し込む
git diff | zcode-ligong -p - --profile reviewer --output json

# 危険コマンドを正規表現で塞ぎつつ worker で実装
zcode-ligong -p "parser.ts の null チェックを直してテストを実行して" \
  --cwd ./my-repo \
  --profile worker \
  --deny-cmd "git\s+push\s+--force"

# メインの zcode.cjs を触らず任意の .cjs エンジンを指定
zcode-ligong -p "こんにちは" --engine "/path/to/custom-zcode.cjs"

# 並列スロット + サーキットブレーカー (終了コード 3) + パス制限 + JSON 自動検証・修復
zcode-ligong -p "src/ を JSON で要約して" \
  --slot worker-1 \
  --max-tool-calls 20 \
  --max-tokens 60000 \
  --allow-paths "src/**" \
  --deny-paths ".env,**/*.key" \
  --expect-json
```

---

## 思考過程とツール呼び出しの監査

実行ログは自動的に秘密情報をマスクし、`~/.zcode-ligong/traces/<sessionId>.jsonl` へ保存されます。

```bash
zcode-ligong trace list
zcode-ligong trace search --denied --tool Bash --since 24h --limit 20
zcode-ligong trace stats --since 7d --group-by model
zcode-ligong inspect <sessionId>
zcode-ligong trace show <sessionId> --thinking-only
zcode-ligong trace show <sessionId> --tools-only --json
```

---

## 内蔵プロファイル

`zcode-ligong config init` で `~/.zcode-ligong/config.json` を生成できます（追加例: [profiles/examples.json](profiles/examples.json)）：

| Profile | 既定モード | 役割 | ガード |
| --- | :---: | --- | --- |
| `reviewer` | `plan` | コードレビュー | `Edit` / `Write` / `Bash` を拒否 |
| `explorer` | `plan` | リポジトリ調査 | `Edit` / `Write` を拒否 |
| `worker` | `build` | 限定スコープ実装 | `trustProjectConfig: false` を維持 |

優先順位：`CLI 引数 > 環境変数 > Profile > config.json > 内蔵デフォルト`。

---

## 仕組みの概要

```mermaid
flowchart LR
  Agent["メイン Agent / シェル / CI"] --> CLI["zcode-ligong CLI"]
  CLI --> Guard["安全ゲート\n(fail-closed + lock + policy)"]
  Guard --> Engine["ローカル ZCode app-server\n(読み取り専用起動)"]
  Engine --> Audit["マスク済み監査ログ\n~/.zcode-ligong/traces/*.jsonl"]
  Engine --> IsoDB["分離セッション DB\n~/.zcode-ligong/db/db.sqlite"]
  Main["メイン ZCode デスクトップ\n(~/.zcode/v2 & cli/db)"] -.->|"認証/設定を参照のみ"| Engine
```

## Agent 連携パック・ビルド済みバイナリ・MCP について

- **Agent 連携パック（推奨）**: [integrations/README.md](integrations/README.md) に [SKILL.md](integrations/zcode-ligong/SKILL.md) とワークフローテンプレートを収録しています。
- **ビルド済み `zcl-core`（任意・ダウンロード不要でも動作）**: 本体の導入は `git clone` + `npm link` を推奨します。GitHub Releases には任意の Rust 補助バイナリ（Windows / Linux / macOS および `SHA256SUMS.txt`）のみが含まれており、Rust を入れずに Windows のプロセスツリー終了や大量トレースの並列検索を使いたい場合のみダウンロードし、`ZCODE_LIGONG_NATIVE_BIN` に絶対パスを指定してください。
- **`zcode-ligong mcp` / `zcode-ligong acp` について（非推奨・補助用途のみ）**: 最小構成の stdio MCP アダプタ（`zcl mcp`）と ACP v1 ブリッジ（`zcl acp`）は、CLI を直接実行できないクライアント向けの補助サポートのみです。通常は CLI + JSONL + `SKILL.md` の直接呼び出しを推奨します。
- **v1.1.0 主な追加機能**: `--resume-last`（`--slot`・`cwd` 分離）、`--json-schema` 検証＋自動修復、`--retries` 指数退避リトライ、`sessions list --source engine` / `usage` / `fork` / `compact` / `cancel-task`、`jobs wait` / `clean`、`worktree diff` / `apply`、高速コールドスタート（`151 ms`）。ZCode `0.18.4` の `.strict()` 権限スキーマ修正を実機 5 問（`bugfix-*`, `--max-tokens 200000`）で検証済み（**5/5 PASS、越境 0、平均 25.5 秒**；3 問終了コード `0`、2 問は修正後の最終ターンで `200k` 熔断；詳細は [docs/benchmarks.md](docs/benchmarks.md)）。
- **v1.0.0 からの基盤**: 隔離 `git worktree` / `--gate` / `diff` 越境監査、Node 22.16+/24 診断（`ZCODE_NODE`）、12 問の `bench/` 評価スイート、オフライン料金表と OTLP JSON エクスポート、`--detach` / `jobs` 管理、`--attach` 添付ファイル検証（シンボリックリンク・ワークスペース外参照を既定拒否）。

## ドキュメント & 品質チェック

- [アーキテクチャ設計（中国語）](docs/architecture.md)
- [プロトコル仕様（中国語）](docs/protocol.md)
- [サブエージェント連携ガイド（中国語）](docs/subagent-guide.md)

```bash
npm run lint     # 依存ゼロの静的解析
npm test         # node:test 単体・統合テスト
npm run mutate   # 依存ゼロのミューテーションテスト
npm run check    # すべて実行
```

## ライセンス

[**MIT + No Capture License (MITNC-1.1)**](LICENSE)（SPDX: `LicenseRef-MITNC-1.1`）。  
第 2(a) 条の除外対象（非対称な AI 研究制限または VIP ゲーティングを行う管理グループ）を除き、MIT に近い自由な利用・改変・再配布・商用利用を許可します。OSI 承認のオープンソースライセンスではなく **Source-Available** ライセンスのため、GitHub 上では `Other` と表示されます。
