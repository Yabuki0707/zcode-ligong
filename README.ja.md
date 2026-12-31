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

**手元の ZCode デスクトップ版を、他のエージェントから安全に呼び出せて「思考過程」まで監査できるヘッドレス作業員に変える CLI。**

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-f97316?style=for-the-badge)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?style=for-the-badge&logo=node.js&logoColor=white)](package.json)
[![Zero Runtime Deps](https://img.shields.io/badge/deps-0_runtime-0ea5e9?style=for-the-badge)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=for-the-badge)](#クイックスタート)
[![Audit](https://img.shields.io/badge/Audit-Thinking%20%2B%20Tools-a855f7?style=for-the-badge)](#思考過程とツール呼び出しの監査)

[**简体中文**](README.md) · [**English**](README.en.md) · [**日本語**](README.ja.md) · [**Español**](README.es.md)

</div>

---

## ぶっちゃけ、何が嬉しいの？

あなたの PC にはすでに ZCode が入っていて、ログインもモデル設定も終わっているはずです。  
ところが、**別のエージェントやスクリプト・CI** から ZCode に仕事を頼もうとした瞬間、4 つの壁にぶつかります。

1. **UI 自動クリックなんて脆すぎる。** `pi -p` や `claude -p`、`codex exec` のように 1 コマンドで JSON / JSONL が欲しい。
2. **素の `zcode.cjs -p` はそのままではこける。** 環境変数不足で起動失敗し、意図しないプロバイダが選ばれ、`--model` も指定できない。
3. **無人実行はガードレールが必須。** 怪しいリポジトリの `zcode.json` が勝手に MCP サーバーを起動したり、並列サブエージェントがレート制限を踏むのは避けたい。
4. **ブラックボックスは怖い。** **何と考えたか（思考過程）**、**どのツールを呼んだか** を後から検証したいし、メイン ZCode の 2GB データベースもロックしたくない。

**`zcode-ligong` はその 4 つをまとめて解決します。**  
ZCode 本体は一切書き換えず、API プロキシもせず、ランタイム依存ゼロ。`app-server --stdio` を直接駆動し、セッション DB をデフォルト分離し、fail-closed な権限制御と伏字付きトレース記録を提供します。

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
```

---

## 思考過程とツール呼び出しの監査

実行ログは自動的に秘密情報をマスクし、`~/.zcode-ligong/traces/<sessionId>.jsonl` へ保存されます。

```bash
zcode-ligong trace list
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
