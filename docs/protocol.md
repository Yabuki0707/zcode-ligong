# 协议契约与事件流规范

## 1. 与底层 ZCode `app-server --stdio` 的交互

ZCode `app-server --stdio` 使用换行分隔的 JSON-RPC 精简消息（无需 `jsonrpc` 字段）。

### 启动与必备环境变量

子进程至少需要以下环境变量才能在不修改安装包的前提下独立启动：

- `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`：指向 `zcode-builtin.json`
- `ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE`：同上
- `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`：指向 `~/.zcode/v2/provider_config.json`
- `ZCODE_CREDENTIALS_FILE`：指向 `~/.zcode/v2/credentials.json`

隔离模式下额外注入：

- `ZCODE_DATA_BASE_DIR`：`~/.zcode-ligong`
- `ZCODE_SESSION_DB_PATH`：`~/.zcode-ligong/db/db.sqlite`

### 生命周期序列

```mermaid
sequenceDiagram
  participant Client as zcode-ligong
  participant Engine as ZCode app-server
  Engine-->>Client: startup/storageState (phase: ready)
  Client->>Engine: session/create (workspace, mode, model, tools)
  Engine->>Client: session/requestRuntimePreferences
  Client-->>Engine: { nativeSearchEnhancementsEnabled }
  Engine-->>Client: session snapshot (sessionId)
  Client->>Engine: session/subscribe (desktop-continuous)
  Client->>Engine: session/send (content, modelSelection)
  Engine->>Client: session/readReplyLanguage
  Client-->>Engine: { language: null }
  opt 需要工具权限时
    Engine->>Client: interaction/requestPermission
    Client-->>Engine: { decision: allow/deny, approved, reason }
  end
  Engine-->>Client: session/event (model.streaming / tool / turn.completed)
  Client->>Engine: session/close
```

### 注意事项

- 部分 provider/模型（例如带推理档位要求的模型）需要在 `session/create` 的 `model` **以及** `session/send` 的 `modelSelection` 中同时携带 `options.reasoningLevel`。
- `interaction/requestUserInput` 在无头模式下无法等待人工输入，统一 fail-closed 返回 `{ cancelled: true }`。

## 2. `zcode-ligong` 对外 JSONL 事件规范

使用 `--output jsonl` 时，stdout 每行输出一个独立 JSON 对象（同样写入 `~/.zcode-ligong/traces/<sessionId>.jsonl`）：

| `type` | 关键字段 | 说明 |
| --- | --- | --- |
| `session` | `sessionId`, `mode`, `model`, `profile`, `cwd`, `isolatedDb`, `enginePath`, `warnings`, `prompt` | 会话启动元信息 |
| `thinking` | `delta` | 模型思维链增量片段 |
| `text_delta` | `delta` | 模型回复文本增量片段 |
| `tool_start` | `callId`, `name`, `input` | 工具调用开始与入参 |
| `tool_end` | `callId`, `name`, `output`, `status`, `durationMs` | 工具调用结束、出参与耗时 |
| `permission` | `toolName`, `decision`, `reason` | 权限引擎裁决记录 |
| `json_repair` | `sessionId`, `reason` | `--expect-json` / `--json-schema` 校验失败触发自动修复回合 |
| `retry` | `attempt`, `maxRetries`, `delayMs`, `previousCode` | `--retries` 瞬态错误指数退避重试 |
| `diff_audit` | `baseCommit`, `changedFiles`, `untrackedFiles`, `deniedFiles`, `outOfScopeFiles` | 回合结束后的工作区越界文件审计 |
| `gate` | `command`, `exitCode`, `durationMs`, `timedOut`, `stdoutTail`, `stderrTail` | `--gate` 验收命令执行结果 |
| `turn_end` | `sessionId`, `stopReason`, `response`, `reasoning`, `toolCalls`, `permissionDecisions`, `usage`, `durationMs`, `traceFile` | 回合成功结束与汇总 |
| `error` | `code`, `message`, `hint`, `sessionId?`, `durationMs?` | 结构化错误与修复建议 |

所有写入轨迹的事件均先经过 `redactSecrets` 脱敏，遮蔽 `sk-...`、`Bearer ...` 与常见敏感键名字段值。
