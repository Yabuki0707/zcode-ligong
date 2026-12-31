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

| 命令 | 采样次数 | 中位数 (ms) | 最小值 (ms) | P95 (ms) | 相对 `zcode-ligong --help` |
| --- | :---: | :---: | :---: | :---: | :---: |
| `zcode-acp --help` | 15 | **197.47** | 184.17 | 260.61 | 0.94× |
| `zcode-ligong --help` | 15 | **211.11** | 167.91 | 242.36 | 1.00× |
| `zcode-ligong --version` | 15 | **218.75** | 179.75 | 239.81 | 1.04× |
| `zcode-open-bridge agent-help --help` | 15 | 462.45 | 414.48 | 482.73 | 2.19× |
| `ZCode-supervisor --help` | 15 | 541.84 | 487.41 | 593.05 | 2.57× |
| `acpx --version` | 15 | 795.69 | 769.99 | 848.84 | 3.77× |
| `acpx --help` | 15 | 829.74 | 798.33 | 916.67 | 3.93× |
| `zcode.cjs --help`（原生底座） | 5 | **2,251.97** | 2,174.14 | 2,350.36 | 10.67× |
| `zcode.cjs --version`（原生底座） | 5 | **2,384.66** | 2,231.96 | 2,397.48 | 11.30× |

原生 `zcode.cjs`（`0.18.4`，`15.49 MB`）单次启动就需要 2.25～2.38 秒；`zcode-ligong` 自身冷启动约 0.21 秒，不到引擎冷启动的 1/10。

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

## 7. 测量边界

- 以上数据仅覆盖**封装层本地开销**，不包含大模型推理延迟、API 网络波动或上游限流时间。
- 实测中不同平台的进程启动开销差异明显（Windows 下 Node/Python 与子进程创建耗时高于 Linux），但相对依赖体积、内存比例与大语料加速趋势具有参考价值。
- 如需比较真实任务中的模型端到端耗时、token 和护栏拦截情况，请使用 [bench/](../bench/README.md) 在你自己的模型与额度下运行。
