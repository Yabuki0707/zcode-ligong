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

**把本机安装的 ZCode 封装成一个可在命令行调用、权限可控、运行记录可查的无头子代理。**

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-f97316?style=for-the-badge)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?style=for-the-badge&logo=node.js&logoColor=white)](package.json)
[![Zero Runtime Deps](https://img.shields.io/badge/deps-0_runtime-0ea5e9?style=for-the-badge)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=for-the-badge)](#快速开始)
[![Audit](https://img.shields.io/badge/Audit-Thinking%20%2B%20Tools-a855f7?style=for-the-badge)](#查看运行记录)

[**简体中文**](README.md) · [**English**](README.en.md) · [**日本語**](README.ja.md) · [**Español**](README.es.md)

</div>

---

## 它解决什么问题

如果电脑里已经安装了 ZCode，并完成了登录和模型配置，想让另一个 Agent、脚本或 CI 直接调用它干活，通常会遇到几个实际困难：

1. **不想依赖桌面界面操作**：自动化场景更适合像 `pi -p`、`claude -p`、`codex exec` 一样，用一条命令拿到结构化 JSON 或流式 JSONL 输出，而不是模拟鼠标点击。
2. **直接跑内置 `zcode.cjs -p` 容易出错**：缺少相关环境变量时无法定位配置文件，默认供应商可能不是你正在使用的那个，也缺少直接指定 `--model` 的入口。
3. **缺少基本的安全边界**：如果目标仓库里自带 `zcode.json` 或 `.zcode/config.json`，可能会自动加载外部 MCP 服务；多个任务同时跑时也容易争抢会话库或触发限流。
4. **事后很难确认它做了什么**：需要能查看模型的思考过程、工具调用和参数，同时不希望影响正在使用的桌面端 ZCode 会话数据库。

`zcode-ligong` 的做法很直接：不修改 ZCode 安装文件，不搭建中间代理，不引入第三方运行时依赖。它直接复用本机 ZCode 的登录状态和模型配置，把会话数据库默认隔离到 `~/.zcode-ligong/db/`，并提供权限策略、运行熔断和脱敏日志记录。

---

## 一眼看懂：它和别的方案差在哪？

| 对比项 | 桌面端 UI 自动化 | 原生 `zcode.cjs -p` | **`zcode-ligong`** |
| --- | :---: | :---: | :---: |
| 无需点 UI / 抢焦点 | ❌ | ✅ | **✅** |
| 零修改主 ZCode 文件 | ✅ | ✅ | **✅** |
| 不污染桌面端任务列表 | ❌ | ✅ | **✅** |
| 默认隔离会话 DB（不抢 WAL 锁） | ❌ | ❌ | **✅** |
| 精准指定模型与推理强度 (`#max`) | ❌ | ❌ | **✅** |
| 实时 JSONL 事件流（对标 `pi`） | ❌ | ❌ | **✅** |
| 思维链 & 工具调用落盘抽查 | ❌ | ❌ | **✅** |
| 项目配置 Fail-Closed 防护 | ❌ | ❌ | **✅** |
| 并发文件锁防限流 | ❌ | ❌ | **✅** |
| 运行时第三方依赖 | — | — | **0 个** |

### 开销与速度实测

**零运行时依赖，同类最快 CLI 冷启动**：冷启动比 `william0wang/zcode-acp` 快 **1.3×**、比 `openclaw/acpx` 快 **5.5×**、比原生 `zcode.cjs` 快 **14.9×**；ACP 握手比 `zcode-acp` 快 **5.2×**、内存省 **74%**。

| 项目 | 运行时生产依赖 | CLI 冷启动 (`--help`) | ACP 握手 / 内存 |
| --- | :---: | :---: | :---: |
| **`zcode-ligong`** | **0** | **151 ms** | **201 ms / 49.9 MB** |
| `william0wang/zcode-acp` (128★) | 16 包 / 10.9 MB | 197 ms (慢 1.3×)\* | 1,043 ms (慢 5.2×) / 190.8 MB (3.8×) |
| `openclaw/acpx` (3,596★) | 76 包 / 36.7 MB | 830 ms (慢 5.5×) | —（仅客户端） |
| `zcode.cjs`（原生引擎 `0.18.4`） | 0 | 2,252 ms (慢 14.9×) | — |

<sub>\* `zcode-acp --help` 仅输出帮助文本；启动 ACP 服务时会加载完整依赖。`zcode-ligong` 常见本地查询命令（`trace list` 167 ms / `jobs list` 170 ms / `config path` 179 ms）同样低于 197 ms。</sub>

完整数据（含 Python 同类项目、Rust 入口探路未采用实测、Windows 兼容性与大轨迹 Rust 分流阈值）见 **[docs/benchmarks.md](docs/benchmarks.md)**。

---

## 它怎么工作（架构一览）

```mermaid
flowchart LR
  Agent["主 Agent / 终端 / 脚本"] -->|"zcode-ligong -p ..."| CLI["zcode-ligong CLI"]
  CLI --> Guard["安全闸门\n(fail-closed + 锁 + 权限策略)"]
  Guard --> Engine["本机 ZCode app-server\n(只读启动, 可换自定义内核)"]
  Engine -->|"流式事件"| Audit["脱敏审计轨迹\n~/.zcode-ligong/traces/*.jsonl"]
  Engine -->|"隔离会话库"| IsoDB["~/.zcode-ligong/db/db.sqlite"]
  Main["主 ZCode 桌面端\n(~/.zcode/v2 & cli/db)"] -.->|"只读引用凭证/注册表"| Engine
  Audit --> Agent
```

> **不影响日常使用的桌面端 ZCode：**  
> 默认不会写入 `~/.zcode/cli/db/db.sqlite`，不会写入桌面端的 `tasks-index.sqlite`，也不会复制或输出你的 API Key。

---

## 30 秒上手

```bash
# 1. 克隆并链接（Node.js >= 18，无需 npm install）
git clone https://github.com/Yabuki0707/zcode-ligong.git zcode-ligong
cd zcode-ligong
npm link

# 2. 先给本机环境做个体检
zcode-ligong doctor
zcode-ligong models
```

```text
zcode-ligong 1.1.0 (node v20.x, win32)
[OK] engine: C:\...\ZCode\resources\glm\zcode.cjs
[OK] builtin-config: C:\...\ZCode\resources\config\provider\zcode-builtin.json
[OK] provider-config: C:\...\.zcode\v2\provider_config.json
[OK] credentials: C:\...\.zcode\v2\credentials.json
[INFO] default model: provider/model#high
[INFO] default mode: plan
[INFO] session db (isolated): C:\...\.zcode-ligong\db\db.sqlite
[INFO] traces dir: C:\...\.zcode-ligong\traces
[INFO] profiles: reviewer, explorer, worker
```

### 运行任务

```bash
# 默认只读 plan 模式，安全无痛
zcode-ligong -p "用 5 句话总结 src/ 下每个模块的职责"

# 像 pi --mode json 一样吃实时 JSONL 事件流
zcode-ligong -p "找出权限策略里可能的边界漏洞" --output jsonl

# 管道塞进 git diff，直接让 reviewer 预设做代码审查
git diff | zcode-ligong -p - --profile reviewer --output json

# 放权给 worker 施工，同时拿正则盯死高危命令
zcode-ligong -p "修复 parser.ts 的空指针并跑测试" \
  --cwd ./my-repo \
  --profile worker \
  --deny-cmd "git\s+push\s+--force"

# 挂载任意自定义 .cjs 内核（不改主 zcode.cjs）
zcode-ligong -p "打个招呼" --engine "/path/to/custom-zcode.cjs"

# 续接上一轮对话（也可直接用 --resume-last 续接最近会话，按 --slot 隔离）
zcode-ligong -p "把你刚才说的第二点落地成补丁" --resume sess_xxxxxxxx
zcode-ligong -p "继续检查边界条件" --resume-last --slot worker-1

# 安全并行槽位 + 隔离 git worktree + 事后 diff 越界审计 + 验证命令 + Schema 校验 + 重试熔断
zcode-ligong -p "修复 parser.ts 的空指针" \
  --slot worker-1 \
  --worktree \
  --gate "npm test" \
  --max-tool-calls 20 \
  --max-tokens 60000 \
  --allow-paths "src/**" \
  --deny-paths ".env,**/*.key" \
  --json-schema ./result.schema.json \
  --retries 2

# 审查并合并托管 worktree 分支（仅允许 zcl/* 分支，且要求当前工作区干净）
zcode-ligong worktree diff zcl/worker-1-xxxx --stat
zcode-ligong worktree apply zcl/worker-1-xxxx --delete-branch
```

### 运行时检查与本地评测集

- `zcode-ligong doctor` 会检查引擎是否依赖 Node.js ≥ 22.16（`DatabaseSync#isTransaction` / `node:sea`）、环境变量代理与 Windows 系统代理、以及 `NODE_EXTRA_CA_CERTS` 证书配置；可通过 `--node` 或 `ZCODE_NODE` 指定引擎运行时。
- [bench/](bench/README.md) 提供了 12 个可复现的小任务（分析、修 Bug、重构、边界检查）和离线校验脚本。运行 `node ./bench/run.mjs --dry-run` 可预览计划。
- **真实引擎实战验证（2026-12-31）**：使用本机 ZCode `0.18.4` + `magpie/cherry-plus/deepseek-v4.1-flash-1214#max` 实跑 `bench/tasks.json` 全部 5 道 `bugfix-*` 修复题（`--max-tokens 200000 --timeout 180`），结果 **5/5 通过校验（`passRate=100%`）、0 越界修改、平均耗时 25.5 s**（其中 3 题正常退出 `0`，2 题在完成修复后的收尾回合被 `MAX_TOKENS_EXCEEDED` 退出 `3` 精准熔断）；过程中还定位并修复了 `src/protocol.mjs` 对 ZCode `0.18.4` `.strict()` 权限/用户输入 Schema 的兼容 bug。完整记录与 `datacurve-ai/deep-swe` 门禁说明见 [docs/benchmarks.md](docs/benchmarks.md#8-真实引擎端到端实测5-道-bugfix--实战验证2026-12-31)。

---

## 查看运行记录

每次运行都会自动把**脱敏后的思考过程、工具输入输出、权限裁决与 Token 用量**保存到 `~/.zcode-ligong/traces/<sessionId>.jsonl`。

```bash
zcode-ligong trace list
zcode-ligong trace search --denied --tool Bash --since 24h --limit 20
zcode-ligong trace stats --since 7d --group-by model --pricing ./pricing.json
zcode-ligong trace export --format otel --since 24h --out traces-otel.json
zcode-ligong inspect <sessionId>
zcode-ligong trace show <sessionId> --thinking-only
zcode-ligong trace show <sessionId> --tools-only --json
```

```jsonc
{"type":"session","sessionId":"sess_xxx","mode":"plan","model":"provider/model#max","isolatedDb":true}
{"type":"thinking","delta":"先检查 policy.mjs 的边界条件..."}
{"type":"tool_start","callId":"call_1","name":"Read","input":{"file_path":"src/policy.mjs"}}
{"type":"permission","toolName":"Read","decision":"allow","reason":"Read-only tool allowed in plan mode."}
{"type":"tool_end","callId":"call_1","name":"Read","status":"completed","durationMs":18}
{"type":"text_delta","delta":"发现一处可优化点：..."}
{"type":"turn_end","stopReason":"success","durationMs":2384,"usage":{"inputTokens":23375,"outputTokens":186}}
```

---

## 子代理预设（Profiles）

跑一次 `zcode-ligong config init` 会生成 `~/.zcode-ligong/config.json`，自带三套常用角色（更多模板见 [profiles/examples.json](profiles/examples.json)）：

| Profile | 默认模式 | 定位 | 关键策略 |
| --- | :---: | --- | --- |
| `reviewer` | `plan` | 代码审查员 | 禁 `Edit`/`Write`/`Bash`，专注 bug 与安全风险 |
| `explorer` | `plan` | 仓库探路员 | 禁 `Edit`/`Write`，结构化输出文件路径与架构 |
| `worker` | `build` | 限定施工员 | 按作用域改代码、跑验证、默认仍拒绝不信任项目配置 |

配置优先级：`CLI 参数 > 环境变量 > Profile > ~/.zcode-ligong/config.json > 内置默认`。

---

<details>
<summary><strong>展开：环境变量 &amp; 退出码速查</strong></summary>

| 变量 | 说明 |
| --- | --- |
| `ZCODE_LIGONG_HOME` | 数据与审计根目录（默认 `~/.zcode-ligong`） |
| `ZCODE_LIGONG_ENGINE` | 自定义 ZCode `.cjs` 内核路径 |
| `ZCODE_LIGONG_MODEL` | 默认模型 `<providerId>/<modelId>[#<reasoning>]` |
| `ZCODE_LIGONG_REASONING` | 默认推理强度（`disabled` / `low` / `medium` / `high` / `max`） |
| `ZCODE_LIGONG_MODE` | 默认权限模式（`plan` / `build` / `edit` / `guarded` / `yolo`） |
| `ZCODE_LIGONG_PROFILE` | 默认预设 Profile |
| `ZCODE_LIGONG_TIMEOUT` | 单回合超时秒数（默认 `300`） |
| `ZCODE_LIGONG_JSON_SCHEMA` | 输出 JSON Schema 校验文件路径（隐含 `--expect-json`） |
| `ZCODE_LIGONG_RETRIES` | 瞬态错误指数退避重试次数（`0`–`10`，默认 `0`） |
| `ZCODE_LIGONG_SHARE_DB` | 设为 `1` 切回主 `~/.zcode/cli/db/db.sqlite` |
| `ZCODE_LIGONG_LOCK` | 设为 `0` 关闭并发文件锁 |
| `ZCODE_LIGONG_TRUST_PROJECT_CONFIG` | 设为 `1` 放行含 `zcode.json` / `.zcode/config.json` 的仓库 |

| 退出码 | 含义 |
| --- | --- |
| `0` | 回合成功完成 |
| `1` | 运行时错误、模型报错、超时、`INVALID_JSON_OUTPUT` 或参数错误 |
| `124` | `jobs wait` 等待后台任务超时 |
| `2` | 前置安全拦截（缺引擎/配置、或项目配置 fail-closed 拒跑） |
| `3` | 硬护栏熔断（超过 `--max-tool-calls`、`--max-tokens` 或 `--max-cost-usd`） |

</details>

<details>
<summary><strong>展开：工程规范、测试与变异测试</strong></summary>

```bash
npm run lint     # 零依赖静态分析（语法、安全规则、无硬编码路径/密钥、无注释政策、LF）
npm test         # node:test 单元 + mock app-server 集成测试（不花一分钱额度）
npm run mutate   # 零依赖变异测试（验证测试套件真能抓 bug）
npm run check    # 一键全跑
```

</details>

---

## 会话管理、后台任务、附件与协议适配

- **会话管理与引擎直查**：除本地轨迹外，支持 `sessions list --source engine` 查询引擎会话库、`sessions usage <sessionId>` 核对官方 token 用量、`sessions fork <sessionId>` 从检查点分叉、`sessions compact <sessionId>` 压缩上下文（可选 `--instructions`），以及 `sessions cancel-task <sessionId> <taskId>` 取消引擎内后台任务。
- **后台任务与队列**：支持 `--detach` 后台运行，配合 `zcode-ligong jobs list / status / logs / wait / cancel / clean` 全周期管理（`wait` 超时返回退出码 `124`，`clean` 跳过运行中任务并支持 `--older-than` 与 `--dry-run`）；支持 `--delivery auto|startNow|queue|guide` 控制回合投递方式。
- **结构化校验与重试**：`--expect-json` 检查合法 JSON 并自动修复一轮，`--json-schema <file>` 进一步按零依赖 JSON Schema 子集校验（内置 ReDoS 与步数预算防护）；`--retries <n>` 仅对未产生写入副作用的瞬态错误做指数退避重试。
- **附件支持**：支持 `--attach <file>` 校验并附加图片/PDF/文本文件元数据（拒绝符号链接并限制数量与大小）。
- **离线成本与 OTLP 导出**：不内置虚构模型价格，未配置价格表时诚实标记 `unpriced`；传入 `--pricing <file>` 后可估算成本、配合 `--max-cost-usd` 熔断，或通过 `trace export --format otel` 导出 OTLP JSON。
- **Agent 集成包（推荐）**：见 [integrations/README.md](integrations/README.md)，包含即插即用的 [SKILL.md](integrations/zcode-ligong/SKILL.md) 与多代理工作流模板（`auto-review.md`、`parallel-explore.md`）。
- **预编译 `zcl-core` 二进制（可选，不下载也能正常使用）**：主程序推荐直接通过 `git clone` + `npm link` 安装。GitHub Releases 仅包含可选的 Rust 辅助二进制（Windows / Linux / macOS 及 `SHA256SUMS.txt`），适合不想本地安装 Rust 工具链、且需要 Windows 进程树清理或大量历史 trace 并行检索的场景；下载后设置绝对路径 `ZCODE_LIGONG_NATIVE_BIN` 即可启用。
- **关于 `zcode-ligong mcp` 与 `zcode-ligong acp`（均为辅助支持，不推荐替代 CLI）**：两者仅用于必须接入 MCP 或 ACP v1（如 `acpx`）的客户端。常规 Agent 接入请直接使用 CLI + JSONL + `SKILL.md`。

## 延伸文档

- [架构设计与质量工程](docs/architecture.md)
- [协议契约与事件流规范](docs/protocol.md)
- [子代理接入与安全调教指南](docs/subagent-guide.md)

## 许可证

本项目采用 [**MITNC-1.1（MIT + No Capture License）**](LICENSE)，SPDX 标识 `LicenseRef-MITNC-1.1`。  
保留接近 MIT 的宽松使用、修改、分发与商业化权利，但排除了符合第 2(a) 条定义的受控组织（对其通用基础模型施加不对称 AI 研究限制或 VIP 门控的主体）。它属于 **Source-Available** 协议，非 OSI 认证开源协议，GitHub 界面会显示为 `Other`。
