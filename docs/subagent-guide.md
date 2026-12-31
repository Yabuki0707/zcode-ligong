# 子代理接入与安全调教指南

## 1. 作为主 Agent 的子代理调用

推荐始终使用 `--output json` 或 `--output jsonl`，并按任务风险选择最小权限模式。

### Node.js / 编排器示例

```js
import { spawnSync } from "node:child_process";

const res = spawnSync(
  "zcode-ligong",
  [
    "-p", "检查 src/auth.ts 的鉴权逻辑是否允许空 token 绕过",
    "--cwd", process.cwd(),
    "--profile", "reviewer",
    "--output", "json",
  ],
  { encoding: "utf8" }
);

const data = JSON.parse(res.stdout);
if (!data.ok) {
  throw new Error(`${data.error.code}: ${data.error.message}`);
}
console.log(data.response);
console.log("Trace:", data.traceFile);
```

### 事后抽查思维链与工具调用

主 Agent 或人类审阅者可随时用 `sessionId` 抽检子代理执行过程：

```bash
zcode-ligong inspect <sessionId>
zcode-ligong trace show <sessionId> --thinking-only
zcode-ligong trace show <sessionId> --tools-only --json
```

## 2. 权限与安全调教建议

1. **最小权限原则**：
   - 分析、总结、代码审查一律使用 `--mode plan`（默认）并配合 `--deny-tools Edit,Write,Bash`。
   - 仅修改代码且无需执行命令时使用 `--mode edit`。
   - 需要跑测试/构建时使用 `--mode build` 并搭配 `--deny-cmd` 拦截高危操作。
   - 仅在完全隔离的沙箱/容器中使用 `--mode yolo`。
2. **防御恶意仓库配置**：不要全局开启 `trustProjectConfig: true`。当仓库包含 `zcode.json` 或 `.zcode/config.json` 时，ZCode 启动可能会自动拉起其中配置的 MCP server。
3. **并发控制**：默认启用 `run.lock` 串行化运行以防 provider 限流；只有确认上游额度充足且使用独立工作目录时才考虑 `--no-lock`。
4. **超时控制**：深度审查或大重构任务可适当上调 `--timeout 600` 或在 `config.json` 中按 profile 定制。
5. **自定义内核切换**：若本地维护多套 ZCode 内核文件，可在 `~/.zcode-ligong/config.json` 中为不同 profile 分别指定 `engine`，无需改动主桌面端配置。

## 3. 退出码约定

| 退出码 | 含义 |
| --- | --- |
| `0` | 回合成功完成 |
| `1` | 运行时错误、模型报错、超时或参数错误 |
| `2` | 前置拦截（未找到引擎/配置、或项目配置 fail-closed 拒绝） |
