# 开销与速度实测报告（`docs/benchmarks.md`）

`zcode-ligong` 是套在本机 ZCode 引擎（`zcode.cjs`）外面的轻量命令行封装层——它不改模型，也不替换 ZCode 自身的 Agent 循环。因此，直接拿 SWE-bench、Terminal-Bench 这类公开编码题库跑分，主要测到的是**模型本身 + ZCode 原生能力**，而不是封装层的价值。

真正能衡量封装层的，是**启动速度、常驻内存、依赖体积、平台兼容性，以及内部工具解析性能**。下面是 2026-12-31 在同一台机器上、零模型额度消耗的实测对比结果。

> 仓库中的 [bench/](../bench/README.md) 仅用于你本机对比不同模型、推理档位和护栏配置，不包含公开模型跑分，也不代表 `zcode-ligong` 的编码能力评分。

---

## 1. 测试环境与方法

- **系统**：Windows 11 (`win32 10.0.26300 x64`)
- **硬件**：Intel Core i9-14900HX (32 核) / 15.73 GB 内存
- **运行时**：Node.js `v24.14.0` / Python `3.14.3` / 本机原生 `zcode.cjs` `0.18.4`
- **采样方式**：
  - CLI 冷启动与 stdio `initialize` 握手均先预热 2 次，再连续采样 15 次（`zcode.cjs` 预热 1 次、采样 5 次）。
  - 进程内存单独在 `initialize` 返回后读取 `WorkingSet64` 与 `PrivateMemorySize64`，避免采样逻辑干扰计时。
  - 所有同类项目均浅克隆到临时隔离目录测量，未改动本仓库或全局环境。

### 对比样本（星数为 2026-12-31 实时查询结果）

| 项目 | GitHub 星数 | 语言 / 许可证 | 定位 | 备注 |
| --- | :---: | --- | --- | --- |
| **`zcode-ligong`（本项目）** | — | JS + 可选 Rust / `MITNC-1.1` | ZCode 无头 CLI + 护栏 + 隔离 + 轨迹 | 主路径 CLI；MCP/ACP 为辅助入口 |
| **`openclaw/acpx`** | 3,596 | TypeScript / `MIT` | 通用 ACP 无头 CLI 客户端 | 仅客户端，无 ACP 服务端模式 |
| **`william0wang/zcode-acp`** | 128 | TypeScript / `Apache-2.0` | ZCode 同类最高星 ACP 适配器 | 面向 Zed / JetBrains |
| **`tizerluo/zcode-open-bridge`** | 21 | Python / `MIT` | ZCode 开放生态桥（CLI + MCP + ACP） | 零依赖单文件脚本 |
| **`AkiGarage/ZCode-supervisor`** | 5 | Python / `MIT` | Codex 侧 ZCode 任务监管脚本 | 零依赖 |
| **`zcode.cjs`（原生底座）** | — | JS 单文件 bundle | ZCode 内置无头引擎 | 对照基准 |

---

## 2. 代码与依赖体积

| 项目 | 源码 / 运行产物 | 直接运行时依赖 | 生产依赖闭包（不含 devDeps） | 全量 `node_modules`（含 devDeps） |
| --- | :---: | :---: | :---: | :---: |
| **`zcode.cjs`（原生底座）** | `15.49 MB`（1 文件） | `0` | — | — |
| **`zcode-ligong`（本项目）** | `0.23 MB`（20 文件）+ 可选 Rust `2.11 MB` | **`0`** | **`0`** | **`0 MB`** |
| **`openclaw/acpx`** | 源码 `1.46 MB`（154 文件）/ 构建 `1.03 MB`（18 文件） | `6` | `76` 个包 / `36.67 MB` | `408` 个包 / `287.48 MB` |
| **`william0wang/zcode-acp`** | 源码 `3.58 MB`（210 文件）/ 构建 `6.73 MB`（840 文件） | `3` | `16` 个包 / `10.93 MB` | `158` 个包 / `85.36 MB` |
| **`tizerluo/zcode-open-bridge`** | `0.46 MB`（8 文件） | **`0`** | **`0`** | — |
| **`AkiGarage/ZCode-supervisor`** | `1.11 MB`（61 文件） | **`0`** | **`0`** | — |

---

## 3. CLI 冷启动耗时（`--version` / `--help`）

`v1.1.0` 已改为 `bin/zcode-ligong.mjs` 入口早退 + `src/cli.mjs` 按子命令动态 `import()` 懒加载；下表更新了 `zcode-ligong` 的复测数据（同机 2026-12-31，预热 2 次 + 采样 15 次），对照项目数据沿用同日同方法实测：

| 命令 | 采样次数 | 中位数 (ms) | 最小值 (ms) | P95 (ms) | 相对 `zcode-ligong --help` |
| --- | :---: | :---: | :---: | :---: | :---: |
| **`zcode-ligong --help`（`v1.1.0`）** | 15 | **150.88** | **121.75** | 232.04 | **1.00×** |
| **`zcode-ligong --version`（`v1.1.0`）** | 15 | **169.39** | 122.62 | **196.91** | 1.12× |
| `zcode-acp --help` | 15 | 197.47 | 184.17 | 260.61 | 1.31× |
| `zcode-open-bridge agent-help --help` | 15 | 462.45 | 414.48 | 482.73 | 3.06× |
| `ZCode-supervisor --help` | 15 | 541.84 | 487.41 | 593.05 | 3.59× |
| `acpx --version` | 15 | 795.69 | 769.99 | 848.84 | 5.27× |
| `acpx --help` | 15 | 829.74 | 798.33 | 916.67 | 5.50× |
| `zcode.cjs --help`（原生底座） | 5 | 2,251.97 | 2,174.14 | 2,350.36 | 14.93× |
| `zcode.cjs --version`（原生底座） | 5 | 2,384.66 | 2,231.96 | 2,397.48 | 15.81× |

同批复测中，懒加载后的常见本地子命令中位数：`trace list --json` **166.83 ms**、`jobs list --json` **170.49 ms**、`config path` **178.83 ms**（均低于 `zcode-acp --help` 的 `197.47 ms`）。原生 `zcode.cjs`（`0.18.4`，`15.49 MB`）单次启动需要 2.25～2.38 秒；`zcode-ligong` 自身冷启动约 0.15 秒，不到引擎冷启动的 1/14。

---

## 4. stdio 协议 `initialize` 握手与常驻内存

| 服务端 | 协议版本 | 握手耗时中位数 (ms) | P95 (ms) | 工作集内存 (MB) | 私有内存 (MB) | Windows 运行状态 |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`zcode-ligong acp`** | ACP `1` | **200.57** | 234.31 | `49.91` | `26.40` | 正常 |
| **`zcode-ligong mcp`** | MCP `2024-11-05` | **202.00** | 233.93 | `49.82` | `26.30` | 正常 |
| **`zcode-open-bridge acp`** | ACP `1` | 407.61 | 465.58 | **`17.20`** | **`4.71`** | 正常（默认 `mode=yolo`） |
| **`william0wang/zcode-acp`** | ACP `1` | 1,043.09 | 1,171.38 | `190.75` | `242.55` | 正常 |
| **`zcode-open-bridge mcp`** | — | — | — | — | — | 报错退出（`ModuleNotFoundError: fcntl`） |

说明：
- `zcode-acp --help` 走了轻量早退路径所以只有 ~197 ms；真正启动 ACP 服务端时加载了完整依赖树和编译产物，握手耗时约 **1,043 ms**，内存为 **`190.75 MB` 工作集 / `242.55 MB` 私有内存**。
- `zcode-open-bridge` 的 Python ACP 进程内存最省（`17.20 MB` 工作集 / `4.71 MB` 私有内存），但启动约慢 2 倍，且它的 MCP 服务端因直接依赖 POSIX 模块 `fcntl`，在 Windows 上无法启动。
- `openclaw/acpx` 是 ACP 客户端而非服务端，因此只参与了 CLI 冷启动和依赖体积对比。

---

## 5. `zcode-ligong` Rust (`zcl-core`) 与纯 JS 轨迹分析对比

| 语料规模 | 操作 | Rust `zcl-core` 中位数 (ms) | 纯 JS 中位数 (ms) | 结论 |
| --- | --- | :---: | :---: | --- |
| 小语料（300 文件 / `2.53 MB` / 36,000 行） | `stats` | `88.80` | **`75.54`** | JS 快 `1.18×`（启动子进程固定开销） |
| 小语料（300 文件 / `2.53 MB` / 36,000 行） | `search` | `87.62` | **`81.66`** | JS 快 `1.07×` |
| 大语料（80 文件 / `32.18 MB` / 480,160 行） | `stats` | **`134.99`** | `318.76` | Rust 快 **`2.36×`** |
| 大语料（80 文件 / `32.18 MB` / 480,160 行） | `search` | **`93.05`** | `232.37` | Rust 快 **`2.50×`** |

基于这组实测，`src/trace.mjs` 已调整为按目录 `.jsonl` 总体积自动分流：
- 默认阈值 **`8 MB`**（可通过 `ZCODE_LIGONG_RUST_THRESHOLD_BYTES` 覆盖，设为 `0` 可强制走 Rust，设为 `ZCODE_LIGONG_NO_RUST=1` 可强制走纯 JS）。
- 小目录直接走 JS 避免跨进程启动开销；大目录自动切给 `zcl-core` 获取 2.3～2.5× 加速。

---

## 6. ZCode `0.18.4` 兼容性核查（零额度）

在本次测试同时对本机已更新的 ZCode `0.18.4` 做了零额度体检：
- `zcl doctor` 全部通过（引擎、builtin/personal 配置、隔离会话库、Rust 辅助程序、Node `24.14.0` 与系统代理探测均正常）。
- 只读扫描 `zcode.cjs` 确认 `zcode-ligong` 依赖的协议字段与方法均仍存在：`session/create`、`session/send`、`session/stop`、`session/subscribe`、`session/fork`、`session/compact`、`session/list`、`session/read`、`session/usage`、`session/cancelBackgroundTask`、`session/requestRuntimePreferences`、`interaction/requestPermission`、`interaction/requestUserInput`、`deliveryKind`、`toolAllowlist`、`toolDenylist`、`attachments`、`isTransaction`、`node:sea`。

---

## 7. 已评估但未采用的方案：Rust CLI 入口（2026-12-31）

在独立临时分支 `feat/rust-cli-entry` 上验证了零依赖极薄 Rust 启动器 `zcl-fast`（`opt-level = 3`, `lto = "thin"`, `strip = "symbols"`，产物 `232 KB` / `237,568 B`，release 编译 `3.77s`）：直接响应 `--version` / `--help` / 无参数调用，其余子命令转发给 `node bin/zcode-ligong.mjs`。

同方法采样（预热 2 次 + 连续 15 次，Windows 11 x64，Node `v24.14.0`，`rustc 1.99.0`）：

| 命令 | 中位数 (ms) | 最小值 (ms) | P95 (ms) | 均值 (ms) | 相对纯 JS 基线 |
| --- | :---: | :---: | :---: | :---: | :---: |
| `node -e ""`（空 Node 底噪） | 129.52 | 117.26 | 260.81 | 140.65 | 运行时下限 |
| `node bin/zcode-ligong.mjs --version` | 165.52 | 145.27 | 265.44 | 175.17 | 1.00× |
| `zcl-fast.exe --version` | **31.59** | 26.45 | 109.87 | 36.56 | **5.24× 更快（−133.93 ms）** |
| `node bin/zcode-ligong.mjs --help` | 148.86 | 137.62 | 154.64 | 147.95 | 1.00× |
| `zcl-fast.exe --help` | **34.72** | 25.87 | 52.16 | 34.57 | **4.29× 更快（−114.14 ms）** |
| `node bin/zcode-ligong.mjs config path` | **158.47** | 142.97 | 188.68 | 161.55 | 1.00× |
| `zcl-fast.exe config path` | 181.75 | 157.97 | 270.98 | 196.38 | **0.87× 更慢（+23.28 ms / +14.7%）** |

**结论（2026-12-31）：未合并并已删除临时分支 `feat/rust-cli-entry`。**

- **收益局限**：只加快了 `--version` / `--help` 这类极少使用的早退命令；对所有真实命令（`config` / `trace` / `jobs` / `doctor` / `run`）反而多了一层子进程转发开销（中位数 **+23.28 ms**，P95 **+82.3 ms**）。
- **分发与维护成本**：需要在多平台分发预编译二进制，并额外维护版本号与 `HELP_TEXT` 同步，破坏纯 ESM 零依赖入口的简洁性。
- **替代方案**：采用纯 JS 入口早退（`bin/zcode-ligong.mjs` 不静态导入业务模块）+ `src/cli.mjs` 按子命令动态 `import()` 懒加载，将 `src/cli.mjs` 模块导入耗时从 `25.68 ms` 压至 `6.37 ms`，并把 `--help` 中位数从 `211.11 ms` 降至 **`150.88 ms`**（零副作用且不拖慢任何真实命令）。Rust 仅保留在 `zcl-core` 真正擅长的场景（>8 MB 轨迹流式分析与进程监管）。

---

## 8. 真实引擎端到端实测：5 道 `bugfix-*` 实战验证（2026-12-31）

> **数据集说明**：公开 `datacurve-ai/deep-swe`（113 题，Harbor 格式）在 GitHub 与 Hugging Face 均需申请门禁授权，且评测环境依赖 Linux Docker + `pier`。因此本次改用本仓库自带 `bench/tasks.json` 中的全部 5 道 `bugfix-*` 修复题，在 Windows 11 本机直接调用真实 ZCode `0.18.4` 引擎与 `magpie/cherry-plus/deepseek-v4.1-flash-1214#max` 模型做端到端实战验证。

### 运行结果（`--max-tokens 200000 --timeout 180`）

| 任务 ID | 退出码 | 校验 | 作用域 | 熔断 | 工具调用 | Tokens（in / out） | 耗时 (ms) |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `bugfix-off-by-one` | `0` | PASS | OK | — | 4 | `163,427 / 3,981` | `29,568` |
| `bugfix-async-race` | `3` | PASS | OK | `MAX_TOKENS_EXCEEDED`（`209,252 > 200,000`） | 5 | `206,339 / 2,913` | `28,231` |
| `bugfix-semver-sort` | `3` | PASS | OK | `MAX_TOKENS_EXCEEDED`（`204,533 > 200,000`） | 4 | `202,356 / 2,177` | `20,951` |
| `bugfix-csv-parser` | `0` | PASS | OK | — | 4 | `163,097 / 3,884` | `28,508` |
| `bugfix-path-traversal` | `0` | PASS | OK | — | 4 | `159,848 / 1,959` | `20,080` |

汇总：`total=5`，`completed=3`，**`verifiedPassed=5`（`passRate=100%`）**，`outOfScopeCount=0`，`breakerTriggered=2`，平均耗时 **`25,468 ms`**；总用量 `in=895,067` / `out=14,914` / `cacheRead=676,992`（缓存命中率 **`75.6%`**）。其中两道题在写入正确修复后的收尾回合跨过 `200,000` token 上限，被护栏按预期以退出码 `3` 熔断（且改码已通过校验、零越界修改）。

### 实战捕获的两个关键事实

1. **ZCode `0.18.4` 基础提示词开销约为 `27.5k` input tokens / 回合**：首次按 `bench/tasks.json` 默认 `--max-tokens 24000` 运行时，5/5 任务在 6.9～12.4 秒内即触发 `MAX_TOKENS_EXCEEDED`（首回合 `inputTokens` 为 `27,498`～`27,551`，`outOfScopeCount=0`）。真实调用时建议将 `--max-tokens` 设在 `200000` 以上（按 4～5 次工具调用估算）。
2. **修复了 `src/protocol.mjs` 与 ZCode `0.18.4` `.strict()` Zod 校验的兼容 bug**：首次放宽至 `200000` 跑时，0/5 通过（4 次 `TURN_TIMEOUT`、1 次 `MAX_TOKENS_EXCEEDED`）。排查轨迹发现 `interaction/requestPermission` 与 `interaction/requestUserInput` 的旧版多余字段（`approved` / `cancelled`）被 ZCode `0.18.4` 的 `.strict()` Schema 拒绝，导致 `Edit` / `Write` / `Bash` 全部被静默拒权。现已收紧为严格契约载荷（`{ decision, reason }` 与 `{ action: "cancel", reason }`），并在 `test/guardrails.test.mjs`、`test/core.test.mjs` 补齐防回归断言。

---

## 9. 测量边界

- **第 1～7 节**仅覆盖**封装层本地开销**，不包含大模型推理延迟、API 网络波动或上游限流时间。
- **第 8 节**为真实 ZCode `0.18.4` + `deepseek-v4.1-flash-1214#max` 端到端冒烟与护栏实测，主要验证协议权限桥接、作用域校验、熔断器与真实任务可用性；不同模型/提示词开销差异较大，不能直接代表封装层本身的速度或跨模型横评排名。
- 实测中不同平台的进程启动开销差异明显（Windows 下 Node/Python 与子进程创建耗时高于 Linux），但相对依赖体积、内存比例与大语料加速趋势具有参考价值。
- 如需比较真实任务中的模型端到端耗时、token 和护栏拦截情况，请使用 [bench/](../bench/README.md) 在你自己的模型与额度下运行。
