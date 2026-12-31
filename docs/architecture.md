# 架构设计与质量工程

## 设计目标

1. **零侵入复用本机 ZCode**：不改动桌面端安装文件、不代理也不复制密钥。
2. **主从彻底隔离**：默认不争抢主 ZCode `cli/db/db.sqlite` WAL 锁，不写入桌面端 `v2/tasks-index.sqlite`。
3. **高内聚低耦合**：每层只承担单一职责，协议、策略、审计、锁、配置、CLI 完全解耦，无需真实模型即可完整单测与变异测试。
4. **面向 Agent 调度**：结构化错误码与修复提示、可流式消费的 JSONL、可事后抽查的思维链与工具轨迹。

## 模块分层图

```mermaid
flowchart TD
  CLI["bin/zcode-ligong.mjs -> src/cli.mjs"] --> Runner["src/runner.mjs"]
  CLI --> TraceRead["src/trace.mjs (list/show/inspect)"]
  Runner --> Config["src/config.mjs"]
  Runner --> Paths["src/paths.mjs"]
  Runner --> Policy["src/policy.mjs"]
  Runner --> Env["src/env.mjs"]
  Runner --> Lock["src/lock.mjs"]
  Runner --> Protocol["src/protocol.mjs"]
  Runner --> TraceWrite["src/trace.mjs (TraceRecorder)"]
  Runner --> Format["src/format.mjs"]
  Protocol --> Policy
  Protocol --> Engine["ZCode app-server --stdio"]
```

## 模块职责

| 模块 | 职责 |
| --- | --- |
| `bin/zcode-ligong.mjs` | 可执行入口，仅委托给 `src/cli.mjs` 并设置退出码 |
| `src/constants.mjs` | 常量、环境变量名、默认目录解析 |
| `src/paths.mjs` | 跨平台引擎/内置配置探测、脱敏 provider 摘要、模型规格解析 |
| `src/config.mjs` | 多层配置合并（CLI > Env > Profile > config.json > 默认）与初始化 |
| `src/env.mjs` | 子进程环境变量构造、隔离 DB 注入、残留 `ZCODE_BASE_URL` 剥离 |
| `src/lock.mjs` | 原子 `wx` 文件锁、PID 存活检测、陈旧锁自动清理 |
| `src/policy.mjs` | 项目配置 fail-closed 检查、mode 校验、工具白/黑名单与命令正则拦截 |
| `src/protocol.mjs` | NDJSON RPC 客户端、反向请求应答、流式思维链/文本/工具事件提取、超时控制 |
| `src/trace.mjs` | 脱敏 JSONL 审计落盘、列表、前缀查找、思维链与工具调用聚合 |
| `src/format.mjs` | `text` / `json` / `jsonl` 输出器与结构化错误提示 |
| `src/runner.mjs` | 端到端生命周期编排：前置检查 → 加锁 → 启动 → 订阅 → 执行 → 审计 → 清理 |
| `src/cli.mjs` | 参数解析与子命令分发 |

## 与主 ZCode 的隔离边界

| 资源 | 默认行为（隔离） | `--share-db` 行为 |
| --- | --- | --- |
| ZCode 安装文件 / `zcode.cjs` | 只读启动 | 只读启动 |
| `v2/tasks-index.sqlite`（桌面列表） | 不写入 | 不写入 |
| `v2/provider_config.json` | 仅按路径只读引用 | 仅按路径只读引用 |
| `v2/credentials.json` | 仅按路径只读引用 | 仅按路径只读引用 |
| 会话数据库 | `~/.zcode-ligong/db/db.sqlite` | `~/.zcode/cli/db/db.sqlite` |
| 审计轨迹（思维链/工具/权限） | `~/.zcode-ligong/traces/*.jsonl` | `~/.zcode-ligong/traces/*.jsonl` |
| 并发锁 | `~/.zcode-ligong/run.lock` | `~/.zcode-ligong/run.lock` |

## 静态分析与测试体系

- **静态分析 (`scripts/lint.mjs` + `eslint.config.mjs`)**：零依赖检查语法、`eval`/`new Function`/`var`/shell 拼接、硬编码用户路径、疑似密钥、代码注释政策与 LF 行尾。
- **单元测试与集成测试 (`test/core.test.mjs` + `test/mock-app-server.mjs`)**：完全离线验证协议交互、权限裁决、隔离环境变量、死锁清理、脱敏与 CLI 行为。
- **变异测试 (`scripts/mutate.mjs`)**：在临时副本目录中对核心模块注入语义变异体并运行测试套件，度量真实杀伤率，杜绝“有覆盖无断言”的伪测试。
- **CI (`.github/workflows/ci.yml`)**：在 Ubuntu 与 Windows、Node 20 与 22 矩阵下自动执行 `lint`、`test` 与 `mutate`。
