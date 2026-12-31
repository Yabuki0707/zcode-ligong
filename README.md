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

**把你本机装好的 ZCode，变成 Agent 随时能调、敢放手、还能抽查脑回路的无头「力工」。**

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-f97316?style=for-the-badge)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?style=for-the-badge&logo=node.js&logoColor=white)](package.json)
[![Zero Runtime Deps](https://img.shields.io/badge/deps-0_runtime-0ea5e9?style=for-the-badge)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=for-the-badge)](#快速开始)
[![Audit](https://img.shields.io/badge/Audit-Thinking%20%2B%20Tools-a855f7?style=for-the-badge)](#抽查力工的脑回路)

[**简体中文**](README.md) · [**English**](README.en.md) · [**日本語**](README.ja.md) · [**Español**](README.es.md)

</div>

---

## 先说人话：这玩意解决什么烦心事？

你电脑里明明已经装好了 ZCode，登录好了账号，模型也配好了。  
但当你真想让**另一个 Agent / 脚本 / CI** 去喊它干点活时，会立刻撞上四堵墙：

1. **不想靠点 UI 抓瞎** — 你想跟 `pi -p`、`claude -p`、`codex exec` 一样一行命令拿 JSON / JSONL，不是看鼠标满屏幕乱点。
2. **原生 `zcode.cjs -p` 一跑就翻车** — 缺环境变量找不到配置、死活默认选 `bigmodel-api` 没额度、连 `--model` 都不让你切。
3. **不敢给它撒开干** — 怕它误改代码、怕不可信仓库里的 `zcode.json` 偷偷拉起 MCP、怕多个子代理并发打爆限流。
4. **干完活像黑盒** — 它到底**怎么想的**（思维链）？**调了什么工具**、传了啥参数？会不会把主 ZCode 2GB 的会话库给锁死？

**`zcode-ligong` 就是专门干这活的：**  
零修改、零代理、零第三方运行时依赖。复用你本机 ZCode 的登录态和模型，**把会话库默认隔离开**，给你一个能管权限、能看脑回路、能随时叫来当子代理的命令行力工。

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

---

## 它怎么干活？（架构一览）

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

> **绝对不碰你正在用的主 ZCode：**  
> 默认不会写入 `~/.zcode/cli/db/db.sqlite`，不会写入桌面端的 `tasks-index.sqlite`，也不会复制或打印你的 API Key。

---

## 30 秒上手

```bash
# 1. 克隆并链接（Node.js >= 18，无需 npm install）
git clone <your-repo-url> zcode-ligong
cd zcode-ligong
npm link

# 2. 先给本机环境做个体检
zcode-ligong doctor
zcode-ligong models
```

```text
zcode-ligong 0.1.0 (node v24.14.0, win32)
[OK] engine: C:\...\ZCode\resources\glm\zcode.cjs
[OK] builtin-config: C:\...\ZCode\resources\config\provider\zcode-builtin.json
[OK] provider-config: C:\...\.zcode\v2\provider_config.json
[OK] credentials: C:\...\.zcode\v2\credentials.json
[INFO] default model: magpie/cherry-plus/deepseek-v4.1-flash-1214#max
[INFO] default mode: plan
[INFO] session db (isolated): C:\...\.zcode-ligong\db\db.sqlite
[INFO] traces dir: C:\...\.zcode-ligong\traces
[INFO] profiles: reviewer, explorer, worker
```

### 派活给力工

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

# 续接上一轮对话
zcode-ligong -p "把你刚才说的第二点落地成补丁" --resume sess_xxxxxxxx
```

---

## 抽查力工的脑回路

每次运行都会自动把**脱敏后的思维链、工具入参/出参、权限裁决与 Token 用量**落盘到 `~/.zcode-ligong/traces/<sessionId>.jsonl`。

```bash
zcode-ligong trace list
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
| `ZCODE_LIGONG_SHARE_DB` | 设为 `1` 切回主 `~/.zcode/cli/db/db.sqlite` |
| `ZCODE_LIGONG_LOCK` | 设为 `0` 关闭并发文件锁 |
| `ZCODE_LIGONG_TRUST_PROJECT_CONFIG` | 设为 `1` 放行含 `zcode.json` / `.zcode/config.json` 的仓库 |

| 退出码 | 含义 |
| --- | --- |
| `0` | 回合成功完成 |
| `1` | 运行时错误、模型报错、超时或参数错误 |
| `2` | 前置安全拦截（缺引擎/配置、或项目配置 fail-closed 拒跑） |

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

## 延伸文档

- [架构设计与质量工程](docs/architecture.md)
- [协议契约与事件流规范](docs/protocol.md)
- [子代理接入与安全调教指南](docs/subagent-guide.md)

## 许可证

本项目采用 [**MITNC-1.1（MIT + No Capture License）**](LICENSE)，SPDX 标识 `LicenseRef-MITNC-1.1`。  
保留接近 MIT 的宽松使用、修改、分发与商业化权利，但排除了符合第 2(a) 条定义的受控组织（对其通用基础模型施加不对称 AI 研究限制或 VIP 门控的主体）。它属于 **Source-Available** 协议，非 OSI 认证开源协议，GitHub 界面会显示为 `Other`。
