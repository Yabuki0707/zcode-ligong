import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MAX_ATTACHMENTS,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  inferMimeType,
  prepareAttachments,
} from "../src/attachments.mjs";
import { ZCodeAppServerClient } from "../src/protocol.mjs";

function makeTempDir(prefix = "zcl-att-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSparseFile(filePath, sizeBytes) {
  const fd = fs.openSync(filePath, "w");
  try {
    fs.ftruncateSync(fd, sizeBytes);
  } finally {
    fs.closeSync(fd);
  }
}

function writeMockZCodeScript(dir, logPath) {
  const scriptPath = path.join(dir, "zcode.cjs");
  const script = `
const fs = require("node:fs");
const readline = require("node:readline");
const logPath = ${JSON.stringify(logPath)};
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
function record(msg) {
  fs.appendFileSync(logPath, JSON.stringify(msg) + "\\n", "utf8");
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record(msg);
  if (msg.method === "session/create") {
    send({ id: msg.id, result: { value: { sessionId: "sess-1" } } });
    return;
  }
  if (msg.method === "session/subscribe") {
    send({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/send") {
    send({ id: msg.id, result: { accepted: true } });
    setTimeout(() => {
      send({
        method: "session/event",
        params: {
          sessionId: msg.params.sessionId,
          type: "turn.completed",
          payload: { resultType: "success", response: "ok" },
        },
      });
    }, 5);
    return;
  }
  if (msg.method === "session/fork") {
    send({ id: msg.id, result: { sessionId: "sess-fork-1", received: msg.params } });
    return;
  }
  if (msg.method === "session/compact") {
    send({ id: msg.id, result: { compacted: true, received: msg.params } });
    return;
  }
  send({ id: msg.id, result: { ok: true } });
});
send({ method: "startup/storageState", params: { phase: "ready" } });
`;
  fs.writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("inferMimeType maps supported extensions and rejects unknown types", () => {
  assert.equal(inferMimeType("photo.png"), "image/png");
  assert.equal(inferMimeType("photo.JPG"), "image/jpeg");
  assert.equal(inferMimeType("photo.jpeg"), "image/jpeg");
  assert.equal(inferMimeType("photo.webp"), "image/webp");
  assert.equal(inferMimeType("anim.gif"), "image/gif");
  assert.equal(inferMimeType("doc.pdf"), "application/pdf");
  assert.equal(inferMimeType("notes.txt"), "text/plain");
  assert.equal(inferMimeType("README.MD"), "text/markdown");
  assert.equal(inferMimeType("data.json"), "application/json");
  assert.equal(inferMimeType("table.csv"), "text/csv");
  assert.equal(inferMimeType("app.log"), "text/plain");

  assert.throws(
    () => inferMimeType("archive.zip"),
    (err) => err.code === "UNSUPPORTED_ATTACHMENT_TYPE"
  );
  assert.throws(
    () => inferMimeType("Makefile"),
    (err) => err.code === "UNSUPPORTED_ATTACHMENT_TYPE"
  );
  assert.equal(inferMimeType("archive.bin", { allowUnknown: true }), "application/octet-stream");
  assert.throws(
    () => inferMimeType("   "),
    (err) => err.code === "INVALID_ATTACHMENT"
  );
});

test("prepareAttachments resolves valid files and enforces schema, existence, count, and size caps", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const subDir = path.join(root, "assets");
  fs.mkdirSync(subDir, { recursive: true });
  const imgFile = path.join(subDir, "shot.png");
  const pdfFile = path.join(subDir, "spec.pdf");
  const txtFile = path.join(subDir, "note.txt");
  fs.writeFileSync(imgFile, Buffer.from("pngdata"));
  fs.writeFileSync(pdfFile, Buffer.from("pdfdata"));
  fs.writeFileSync(txtFile, "hello");

  assert.deepEqual(prepareAttachments([]), []);
  assert.deepEqual(prepareAttachments(undefined), []);

  const prepared = prepareAttachments(["assets/shot.png", "assets/spec.pdf", txtFile], { baseDir: root });
  assert.deepEqual(prepared, [
    {
      ref: imgFile,
      fileName: "shot.png",
      mime: "image/png",
      bytes: 7,
      sourceKind: "local_file",
    },
    {
      ref: pdfFile,
      fileName: "spec.pdf",
      mime: "application/pdf",
      bytes: 7,
      sourceKind: "local_file",
    },
    {
      ref: txtFile,
      fileName: "note.txt",
      mime: "text/plain",
      bytes: 5,
      sourceKind: "local_file",
    },
  ]);

  assert.throws(
    () => prepareAttachments(["assets/missing.png"], { baseDir: root }),
    (err) => err.code === "ATTACHMENT_NOT_FOUND"
  );
  assert.throws(
    () => prepareAttachments(["assets"], { baseDir: root }),
    (err) => err.code === "INVALID_ATTACHMENT"
  );

  const manyFiles = [];
  for (let i = 0; i < MAX_ATTACHMENTS + 1; i++) {
    const p = path.join(root, `f${i}.txt`);
    fs.writeFileSync(p, "x");
    manyFiles.push(p);
  }
  assert.throws(
    () => prepareAttachments(manyFiles, { baseDir: root }),
    (err) => err.code === "TOO_MANY_ATTACHMENTS"
  );

  const bigImg = path.join(root, "huge.png");
  createSparseFile(bigImg, MAX_IMAGE_BYTES + 1);
  assert.throws(
    () => prepareAttachments([bigImg], { baseDir: root }),
    (err) => err.code === "ATTACHMENT_TOO_LARGE"
  );

  const mediumDoc = path.join(root, "medium.pdf");
  createSparseFile(mediumDoc, MAX_IMAGE_BYTES + 1);
  assert.equal(prepareAttachments([mediumDoc], { baseDir: root })[0].bytes, MAX_IMAGE_BYTES + 1);

  const bigDoc = path.join(root, "huge.pdf");
  createSparseFile(bigDoc, MAX_FILE_BYTES + 1);
  assert.throws(
    () => prepareAttachments([bigDoc], { baseDir: root }),
    (err) => err.code === "ATTACHMENT_TOO_LARGE"
  );

  const badExt = path.join(root, "script.exe");
  fs.writeFileSync(badExt, "mz");
  assert.throws(
    () => prepareAttachments([badExt], { baseDir: root }),
    (err) => err.code === "UNSUPPORTED_ATTACHMENT_TYPE"
  );

  const outsideDir = makeTempDir("zcl-att-out-");
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const outsideFile = path.join(outsideDir, "outside.txt");
  fs.writeFileSync(outsideFile, "secret", "utf8");
  assert.throws(
    () => prepareAttachments([outsideFile], { baseDir: root }),
    (err) => err.code === "ATTACHMENT_OUTSIDE_WORKSPACE"
  );
  assert.equal(prepareAttachments([outsideFile], { baseDir: root, allowOutsideBase: true })[0].ref, outsideFile);
});

test("ZCodeAppServerClient wires attachments, delivery, session/fork, and session/compact", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const logPath = path.join(root, "rpc.jsonl");
  const mockEngine = writeMockZCodeScript(root, logPath);
  const sampleFile = path.join(root, "sample.txt");
  fs.writeFileSync(sampleFile, "attachment content", "utf8");
  const attachments = prepareAttachments(["sample.txt"], { baseDir: root });

  const client = new ZCodeAppServerClient({
    enginePath: mockEngine,
    cwd: root,
    env: { ...process.env },
  });

  client.start();
  try {
    await client.waitForStorageReady(5000);
    const created = await client.createSession({ workspacePath: root, mode: "plan" });
    await client.subscribe(created.sessionId);

    const plainTurn = await client.sendTurn({
      sessionId: created.sessionId,
      content: "plain",
      timeoutMs: 5000,
    });
    assert.equal(plainTurn.ok, true);

    const emptyAttTurn = await client.sendTurn({
      sessionId: created.sessionId,
      content: "empty-att",
      attachments: [],
      timeoutMs: 5000,
    });
    assert.equal(emptyAttTurn.ok, true);

    const attTurn = await client.sendTurn({
      sessionId: created.sessionId,
      content: "with-att",
      attachments,
      delivery: "queue",
      timeoutMs: 5000,
    });
    assert.equal(attTurn.ok, true);

    await assert.rejects(
      () =>
        client.sendTurn({
          sessionId: created.sessionId,
          content: "bad-delivery",
          delivery: "invalid",
          timeoutMs: 5000,
        }),
      (err) => err.code === "INVALID_DELIVERY_MODE"
    );

    const forkDefault = await client.forkSession({ sessionId: created.sessionId });
    assert.deepEqual(forkDefault.received, {
      sessionId: created.sessionId,
      target: { kind: "latestCheckpoint" },
    });

    const forkExplicit = await client.forkSession({
      sessionId: created.sessionId,
      target: { kind: "checkpoint", checkpointId: "cp-7" },
      expectedRevision: 3,
    });
    assert.deepEqual(forkExplicit.received, {
      sessionId: created.sessionId,
      target: { kind: "checkpoint", checkpointId: "cp-7" },
      expectedRevision: 3,
    });

    const compactDefault = await client.compactSession({ sessionId: created.sessionId });
    assert.deepEqual(compactDefault.received, { sessionId: created.sessionId });

    const compactExplicit = await client.compactSession({
      sessionId: created.sessionId,
      inputId: "in-9",
      instructions: "Keep errors",
      expectedRevision: 4,
    });
    assert.deepEqual(compactExplicit.received, {
      sessionId: created.sessionId,
      inputId: "in-9",
      instructions: "Keep errors",
      expectedRevision: 4,
    });
  } finally {
    await client.stop();
  }

  const sendCalls = readJsonl(logPath).filter((m) => m.method === "session/send");
  assert.equal(sendCalls.length, 3);
  assert.equal("attachments" in sendCalls[0].params, false);
  assert.equal("delivery" in sendCalls[0].params, false);
  assert.equal("attachments" in sendCalls[1].params, false);
  assert.equal("delivery" in sendCalls[1].params, false);
  assert.deepEqual(sendCalls[2].params.attachments, attachments);
  assert.equal(sendCalls[2].params.delivery, "queue");
});
