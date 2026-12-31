# AGENTS.md

`zcode-ligong` 是零运行时依赖的 Node.js >= 18 ESM 无头 CLI（含可选 Rust 辅助程序 `crates/zcl-core`）。

## 规则固化与文档原则

- 说明文档保持精简，能用静态分析或测试锁死的约束必须写进 `scripts/lint.mjs`、`oxlint`、`test/` 或 `scripts/mutate.mjs`，避免仅靠文字约定。
- 修改代码、版本号、CLI 参数、协议契约或实测数据时，同一批次同步更新对应文档，禁止保留过时说明。
- 保持仓库零运行时依赖，不要安装 `node_modules/`；如使用 `oxlint`，走全局安装。

## Git 提交规范

- 严禁巨型功能提交：按单一职责拆分为小而原子的提交（功能、修复、重构、测试、文档分开）。
- 提交标题简短清晰，使用 Conventional Commits 格式，建议不超过 60 字符（如 `fix(protocol): match strict schemas`）。
- 未经用户明确确认，禁止 `git push`、合并到 `main`、打 tag 或对外发布。

## 硬规则与不变量

以下不变量由 `scripts/lint.mjs` 自动校验：

- `src/`、`bin/`、`crates/zcl-core/src/` 保持零注释与 LF 换行。
- `bin/zcode-ligong.mjs` 禁止静态 `import`；`src/cli-help.mjs` 禁止任何 `import`（冷启动快退路径）。
- `package.json`、`src/cli-help.mjs`、`crates/zcl-core/Cargo.toml` 版本号必须一致。
- 新增 `test/*.test.mjs` 必须注册到 `package.json` 的 `scripts.test`。
- `src/cli-help.mjs` 的 `MAX_TIMEOUT_SEC` 与 `src/protocol.mjs` 的 `MAX_TIMEOUT_MS` 保持同步；`crates/zcl-core/src/trace.rs` 覆盖 `src/shared/usage.mjs` 的缓存 token 键。

## 验证命令

```bash
npm run lint                      # 静态分析与仓库不变量（必跑）
npm run lint:oxlint               # 若本机已安装，要求 0 errors
npm test                          # 默认模式单元 + 集成测试
ZCODE_LIGONG_NO_RUST=1 npm test   # 纯 JS 回退模式测试
npm run mutate                    # 改动核心逻辑/护栏时运行
```

## 文档入口

- [docs/architecture.md](docs/architecture.md)：模块职责与质量工程
- [docs/protocol.md](docs/protocol.md)：协议契约与事件流
- [docs/benchmarks.md](docs/benchmarks.md)：实测数据与对比边界
