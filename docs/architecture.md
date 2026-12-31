# 架构设计与质量工程

## 设计目标

1. **零侵入复用本机 ZCode**：不改动桌面端安装文件、不代理也不复制密钥。
2. **主从彻底隔离**：默认不争抢主 ZCode `cli/db/db.sqlite` WAL 锁，不写入桌面端 `v2/tasks-index.sqlite`。
3. **高内聚低耦合**：每层只承担单一职责，跨模块通用原语统一收口在 `src/shared/`，协议、策略、审计、锁、配置、运行编排与 CLI 解耦，无需真实模型即可完整单测与变异测试。
4. **面向 Agent 调度**：结构化错误码与修复提示、可流式消费的 JSONL、可事后抽查的思维链与工具轨迹。

## 模块分层图

```mermaid
flowchart TD
  CLI["bin/zcode-ligong.mjs -> src/cli.mjs"] --> Runner["src/runner.mjs"]
  CLI --> Jobs["src/jobs.mjs"]
  CLI --> Cost["src/cost.mjs"]
  CLI --> TraceRead["src/trace.mjs (list/show/search/stats/export)"]
  CLI --> MCP["src/mcp.mjs"]
  CLI --> ACP["src/acp.mjs"]
  MCP --> Runner
  ACP --> Runner
  Runner --> Config["src/config.mjs"]
  Runner --> Paths["src/paths.mjs"]
  Runner --> Policy["src/policy.mjs"]
  Runner --> Env["src/env.mjs"]
  Runner --> Lock["src/lock.mjs"]
  Runner --> Runtime["src/runtime.mjs"]
  Runner --> Worktree["src/worktree.mjs"]
  Runner --> Attachments["src/attachments.mjs"]
  Runner --> Cost
  Runner --> Protocol["src/protocol.mjs"]
  Runner --> TraceWrite["src/trace.mjs (TraceRecorder)"]
  Runner --> Format["src/format.mjs"]
  Protocol --> Policy
  Protocol --> Native["src/native.mjs"]
  TraceWrite --> Native
  Protocol --> Engine["ZCode app-server --stdio"]
  Shared["src/shared/* (values / glob / usage / process / redact / jsonrpc-stdio)"]
  Runner -.-> Shared
  Policy -.-> Shared
  Worktree -.-> Shared
  Cost -.-> Shared
  TraceWrite -.-> Shared
  Protocol -.-> Shared
  MCP -.-> Shared
  ACP -.-> Shared
  Jobs -.-> Shared
  Lock -.-> Shared
  Native -.-> Shared
```

## 模块职责

### 入口与编排

| 模块 | 职责 |
| --- | --- |
| `bin/zcode-ligong.mjs` | 零静态导入可执行入口：`-v`/`-h`/无参数直接早退，其余动态加载 `src/cli.mjs` |
| `src/cli-help.mjs` | 零依赖常量模块（`APP_NAME`、`APP_VERSION`、`HELP_TEXT`、`MAX_TIMEOUT_SEC`） |
| `src/cli.mjs` | 参数解析、`--detach` 旗标安全剥离与按子命令动态 `import()` 懒加载分发 |
| `src/runner.mjs` | 阶段化编排：`prepareRunContext` → `resolveBaselineCommit` → `executeTurnWithJsonRepair` → `runPostTurnChecks`（diff 审计、成本熔断、gate）→ 清理 |
| `src/mcp.mjs` | 可选辅助 stdio MCP 服务（基于 `shared/jsonrpc-stdio.mjs`） |
| `src/acp.mjs` | 可选辅助 stdio ACP v1 桥（基于 `shared/jsonrpc-stdio.mjs`，支持 `AbortController` 真取消） |

### 领域模块

| 模块 | 职责 |
| --- | --- |
| `src/constants.mjs` | 常量、环境变量名、默认目录解析 |
| `src/paths.mjs` | 跨平台引擎/内置配置探测、脱敏 provider 摘要、模型规格解析 |
| `src/config.mjs` | 多层配置合并（CLI > Env > Profile > config.json > 默认）与初始化 |
| `src/env.mjs` | 子进程环境变量构造、隔离 DB 注入、代理透传、残留 `ZCODE_BASE_URL` 剥离 |
| `src/lock.mjs` | 原子 `wx` 文件锁、PID 存活检测、陈旧锁安全回收 |
| `src/policy.mjs` | 项目配置 fail-closed 检查、mode 校验、工具/路径白黑名单与命令正则拦截 |
| `src/runtime.mjs` | ZCode Node.js 运行时兼容性探测、系统代理与 TLS CA 检查 |
| `src/worktree.mjs` | 托管 git worktree 创建、diff 越界审计、gate 命令执行与清理 |
| `src/attachments.mjs` | 附件路径、MIME 类型与大小校验 |
| `src/cost.mjs` | 离线价格表校验、运行成本估算与 OTLP JSON 导出 |
| `src/jobs.mjs` | `--detach` 后台任务管理、日志尾部安全读取与进程树终止 |
| `src/protocol.mjs` | NDJSON RPC 客户端、反向请求应答、`AbortSignal` 取消、流式事件提取与超时控制 |
| `src/trace.mjs` | 脱敏 JSONL 审计落盘、检索与统计，以及基于体积阈值的 Rust `zcl-core` 自动分流 |
| `src/native.mjs` | 可选 Rust 辅助二进制 `zcl-core` 探测与最小化环境变量调用封装 |
| `src/format.mjs` | `text` / `json` / `jsonl` 输出器与结构化错误提示 |

### 共享原语 (`src/shared/`)

| 模块 | 职责 |
| --- | --- |
| `src/shared/values.mjs` | `isPlainObject`、`isExistingFile`、`createCodedError`、`SUCCEEDED_STATUSES`、`VALID_GROUP_BY`、`classifyExecutionStatus` |
| `src/shared/glob.mjs` | 统一路径归一化与 glob 编译匹配 |
| `src/shared/usage.mjs` | 统一 Token 计数提取、计费拆解与多回合用量合并 |
| `src/shared/process.mjs` | 统一 `isPidAlive`、`sleepSync` 与跨平台进程树终止 |
| `src/shared/redact.mjs` | 统一敏感信息与凭据正则脱敏 |
| `src/shared/jsonrpc-stdio.mjs` | 通用 stdio JSON-RPC 2.0 传输层（行解析、串行队列、错误处理、预解析钩子） |
| `src/shared/json-schema.mjs` | 零依赖 JSON Schema 子集校验器（带 ReDoS 防护、步数预算、大小与符号链接限制） |

### 可选 Rust 辅助组件 (`crates/zcl-core/`)

| 模块 | 职责 |
| --- | --- |
| `src/main.rs` | `version` / `supervise` / `trace` 子命令入口 |
| `src/supervise.rs` | Windows Job Object 与 POSIX 进程组监管 |
| `src/trace.rs` | 大语料（默认 ≥8 MB）并行流式轨迹扫描与统计（状态分类与 JS 对齐） |
| `src/redact.rs` | 对应 JS `shared/redact.mjs` 的批量脱敏实现 |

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

- **静态分析 (`scripts/lint.mjs` + `eslint.config.mjs`)**：零依赖检查语法、`eval`/`new Function`/`var`/shell 拼接、硬编码用户路径、疑似密钥、代码注释政策、LF 行尾，以及仓库硬不变量（版本号同步、`bin/zcode-ligong.mjs` 禁止静态导入、`src/cli-help.mjs` 零导入、`MAX_TIMEOUT_SEC` 派生校验、`test/*.test.mjs` 全量注册、JS/Rust cache-read token 键名一致性）。
- **单元测试与集成测试 (`test/*.test.mjs` + `test/mock-app-server.mjs`)**：完全离线验证协议交互、取消语义、权限裁决、隔离环境变量、死锁清理、脱敏、工作树审计、后台任务、成本导出、MCP/ACP 桥与 CLI 行为。
- **变异测试 (`scripts/mutate.mjs`)**：在临时副本目录中对核心模块与共享原语注入语义变异体并运行测试套件，度量真实杀伤率。
- **CI (`.github/workflows/ci.yml`)**：在 Ubuntu、macOS 与 Windows、Node 18/20/22 矩阵下自动执行 `lint`、`test`（含 Rust 与纯 JS 回退）与 `mutate`。
