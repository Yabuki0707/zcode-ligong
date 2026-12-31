import path from "node:path";
import {
  assertEnginePrerequisites,
  openManagedEngineClient,
  resolveRuntimeContext,
} from "./runner-bootstrap.mjs";
import { redactSecrets } from "./shared/redact.mjs";
import { createCodedError } from "./shared/values.mjs";
import { assertSafeSessionId } from "./trace.mjs";

async function withEngineClient({ cli = {}, env = process.env, cwd = process.cwd() }, actionFn) {
  const resolvedCwd = path.resolve(cwd);
  const ctx = resolveRuntimeContext({ cli, env });
  const runtime = assertEnginePrerequisites({ ctx, resolvedCwd, env });
  const { client, lockHandle } = await openManagedEngineClient({
    ctx,
    runtime,
    cwd: resolvedCwd,
    env,
    withPolicy: false,
  });

  try {
    return await actionFn({ client, ctx, resolvedCwd });
  } finally {
    try {
      await client.stop();
    } catch {
      void client;
    }
    if (lockHandle) {
      try {
        lockHandle.release();
      } catch {
        void lockHandle;
      }
    }
  }
}

export async function forkSessionCommand({
  sessionId,
  target = { kind: "latestCheckpoint" },
  expectedRevision,
  cwd = process.cwd(),
  cli = {},
  env = process.env,
} = {}) {
  const safeId = assertSafeSessionId(sessionId);
  return withEngineClient({ cli, env, cwd }, async ({ client, resolvedCwd }) => {
    await client.resumeSession({ sessionId: safeId, workspacePath: resolvedCwd });
    const raw = await client.forkSession({ sessionId: safeId, target, expectedRevision });
    const value = raw?.value ?? raw;
    const newSessionId = value?.sessionId ?? value?.session?.sessionId ?? raw?.sessionId ?? null;
    await client.closeSession(safeId);
    if (newSessionId) await client.closeSession(newSessionId);
    return redactSecrets({ ok: true, sourceSessionId: safeId, newSessionId, result: value });
  });
}

export async function compactSessionCommand({
  sessionId,
  inputId,
  instructions,
  expectedRevision,
  cwd = process.cwd(),
  cli = {},
  env = process.env,
} = {}) {
  const safeId = assertSafeSessionId(sessionId);
  return withEngineClient({ cli, env, cwd }, async ({ client, resolvedCwd }) => {
    await client.resumeSession({ sessionId: safeId, workspacePath: resolvedCwd });
    const raw = await client.compactSession({
      sessionId: safeId,
      inputId,
      instructions,
      expectedRevision,
    });
    const value = raw?.value ?? raw;
    await client.closeSession(safeId);
    return redactSecrets({ ok: true, sessionId: safeId, result: value });
  });
}

export async function listEngineSessionsCommand({
  cwd = process.cwd(),
  limit = 50,
  sessionIds,
  cli = {},
  env = process.env,
} = {}) {
  return withEngineClient({ cli, env, cwd }, async ({ client, resolvedCwd }) => {
    const sessions = await client.listSessions({
      workspacePath: resolvedCwd,
      limit,
      sessionIds,
    });
    return redactSecrets({ ok: true, sessions });
  });
}

export async function getEngineSessionUsageCommand({
  sessionId,
  cwd = process.cwd(),
  cli = {},
  env = process.env,
} = {}) {
  const safeId = assertSafeSessionId(sessionId);
  return withEngineClient({ cli, env, cwd }, async ({ client }) => {
    const usage = await client.getSessionUsage({ sessionId: safeId });
    return redactSecrets({ ok: true, sessionId: safeId, usage });
  });
}

export async function cancelBackgroundTaskCommand({
  sessionId,
  taskId,
  cwd = process.cwd(),
  cli = {},
  env = process.env,
} = {}) {
  const safeId = assertSafeSessionId(sessionId);
  const safeTaskId = String(taskId || "").trim();
  if (!safeTaskId) {
    throw createCodedError("INVALID_TASK_ID", "taskId is required for cancelBackgroundTaskCommand.");
  }
  return withEngineClient({ cli, env, cwd }, async ({ client, resolvedCwd }) => {
    await client.resumeSession({ sessionId: safeId, workspacePath: resolvedCwd });
    const raw = await client.cancelBackgroundTask({ sessionId: safeId, taskId: safeTaskId });
    const value = raw?.value ?? raw;
    await client.closeSession(safeId);
    return redactSecrets({ ok: true, sessionId: safeId, taskId: safeTaskId, result: value });
  });
}
