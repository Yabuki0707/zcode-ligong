import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { getLigongPaths } from "../src/config.mjs";
import { buildEngineEnv } from "../src/env.mjs";
import {
  MIN_ZCODE_NODE_MAJOR,
  MIN_ZCODE_NODE_MINOR,
  buildRuntimeDiagnostics,
  compareSemver,
  detectEngineRequirements,
  detectProxySettings,
  detectSystemProxy,
  detectTlsCaConfig,
  extractProxyEnv,
  maskProxyUrl,
  probeNodeBinary,
  resolveNodeRuntime,
} from "../src/runtime.mjs";

function makeTempDir(prefix = "zcl-runtime-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("compareSemver handles leading v, prereleases, build metadata, and invalid input", () => {
  assert.equal(MIN_ZCODE_NODE_MAJOR, 22);
  assert.equal(MIN_ZCODE_NODE_MINOR, 16);

  assert.equal(compareSemver("22.16.0", "22.16.0"), 0);
  assert.equal(compareSemver("v22.16.0", "22.16.0"), 0);
  assert.equal(compareSemver("V22.16.0+build.123", "22.16.0"), 0);
  assert.equal(compareSemver("22.15.9", "22.16.0"), -1);
  assert.equal(compareSemver("22.16.1", "22.16.0"), 1);
  assert.equal(compareSemver("24.0.0", "22.99.99"), 1);
  assert.equal(compareSemver("22.16", "22.16.0"), 0);

  assert.equal(compareSemver("22.16.0-alpha.1", "22.16.0"), -1);
  assert.equal(compareSemver("22.16.0", "22.16.0-rc.1"), 1);
  assert.equal(compareSemver("22.16.0-alpha.2", "22.16.0-alpha.10"), -1);
  assert.equal(compareSemver("22.16.0-alpha.1", "22.16.0-beta"), -1);
  assert.equal(compareSemver("22.16.0-1", "22.16.0-alpha"), -1);
  assert.equal(compareSemver("22.16.0-alpha", "22.16.0-alpha.1"), -1);
  assert.equal(compareSemver("22.16.0-alpha.1", "22.16.0-alpha.1"), 0);

  assert.equal(Number.isNaN(compareSemver("not-a-version", "22.16.0")), true);
  assert.equal(Number.isNaN(compareSemver("", "22.16.0")), true);
  assert.equal(Number.isNaN(compareSemver(null, "22.16.0")), true);
});

test("detectEngineRequirements detects markers, handles missing file, and refreshes on change", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.deepEqual(detectEngineRequirements(path.join(root, "missing.cjs")), {
    exists: false,
    requiresIsTransaction: false,
    requiresNodeSea: false,
    minNodeVersion: null,
  });
  assert.deepEqual(detectEngineRequirements(null), {
    exists: false,
    requiresIsTransaction: false,
    requiresNodeSea: false,
    minNodeVersion: null,
  });

  const plainBundle = path.join(root, "plain.cjs");
  fs.writeFileSync(plainBundle, "console.log('hello');\n", "utf8");
  assert.deepEqual(detectEngineRequirements(plainBundle), {
    exists: true,
    requiresIsTransaction: false,
    requiresNodeSea: false,
    minNodeVersion: null,
  });

  const txBundle = path.join(root, "tx.cjs");
  fs.writeFileSync(txBundle, "const x = db.isTransaction;\n", "utf8");
  assert.deepEqual(detectEngineRequirements(txBundle), {
    exists: true,
    requiresIsTransaction: true,
    requiresNodeSea: false,
    minNodeVersion: "22.16.0",
  });

  const seaBundle = path.join(root, "sea.cjs");
  fs.writeFileSync(seaBundle, "const sea = require('node:sea');\n", "utf8");
  assert.deepEqual(detectEngineRequirements(seaBundle), {
    exists: true,
    requiresIsTransaction: false,
    requiresNodeSea: true,
    minNodeVersion: "22.16.0",
  });

  fs.writeFileSync(seaBundle, "const sea = require('node:sea'); const tx = db.isTransaction;\n", "utf8");
  const nextTime = new Date(Date.now() + 2000);
  fs.utimesSync(seaBundle, nextTime, nextTime);
  assert.deepEqual(detectEngineRequirements(seaBundle), {
    exists: true,
    requiresIsTransaction: true,
    requiresNodeSea: true,
    minNodeVersion: "22.16.0",
  });
});

test("probeNodeBinary probes current process.execPath and fails cleanly on missing binary", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const currentProbe = probeNodeBinary(process.execPath);
  assert.equal(currentProbe.ok, true);
  assert.equal(currentProbe.version, process.versions.node);
  assert.equal(typeof currentProbe.meetsMinVersion, "boolean");
  assert.equal(typeof currentProbe.hasIsTransaction, "boolean");
  assert.equal(typeof currentProbe.hasNodeSea, "boolean");
  assert.equal(currentProbe.reason, null);
  assert.equal(
    currentProbe.meetsMinVersion,
    compareSemver(process.versions.node, "22.16.0") >= 0
  );

  const missingPath = path.join(root, "no-such-node-bin");
  const missingProbe = probeNodeBinary(missingPath);
  assert.equal(missingProbe.ok, false);
  assert.equal(missingProbe.path, missingPath);
  assert.equal(missingProbe.version, null);
  assert.equal(missingProbe.meetsMinVersion, false);
  assert.equal(missingProbe.hasIsTransaction, false);
  assert.equal(missingProbe.hasNodeSea, false);
  assert.equal(typeof missingProbe.reason, "string");
  assert.ok(missingProbe.reason.length > 0);

  const emptyProbe = probeNodeBinary("   ");
  assert.equal(emptyProbe.ok, false);
  assert.equal(emptyProbe.reason, "missing_path");
});

test("resolveNodeRuntime handles explicit valid, explicit invalid, env override, and fallback", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const plainBundle = path.join(root, "plain.cjs");
  fs.writeFileSync(plainBundle, "module.exports = {};\n", "utf8");

  const explicitValid = resolveNodeRuntime({
    enginePath: plainBundle,
    env: {},
    explicitNode: process.execPath,
  });
  assert.equal(explicitValid.ok, true);
  assert.equal(explicitValid.source, "explicit");
  assert.equal(explicitValid.version, process.versions.node);
  assert.equal(explicitValid.reason, null);

  const envValid = resolveNodeRuntime({
    enginePath: plainBundle,
    env: { ZCODE_NODE: process.execPath },
  });
  assert.equal(envValid.ok, true);
  assert.equal(envValid.source, "env:ZCODE_NODE");
  assert.equal(envValid.version, process.versions.node);

  const missingNode = path.join(root, "missing-node");
  const explicitInvalid = resolveNodeRuntime({
    enginePath: plainBundle,
    env: {},
    explicitNode: missingNode,
  });
  assert.equal(explicitInvalid.ok, false);
  assert.equal(explicitInvalid.source, "explicit");
  assert.equal(explicitInvalid.nodePath, missingNode);
  assert.equal(typeof explicitInvalid.reason, "string");
  assert.ok(explicitInvalid.reason.length > 0);

  const envInvalid = resolveNodeRuntime({
    enginePath: plainBundle,
    env: { ZCODE_NODE: missingNode },
  });
  assert.equal(envInvalid.ok, false);
  assert.equal(envInvalid.source, "env:ZCODE_NODE");
  assert.equal(typeof envInvalid.reason, "string");

  const fallback = resolveNodeRuntime({
    enginePath: plainBundle,
    env: { PATH: "", HOME: root, USERPROFILE: root },
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.source, "current");
  assert.equal(fallback.version, process.versions.node);
  assert.ok(Array.isArray(fallback.checked));
  assert.ok(fallback.checked.length >= 1);
});

test("maskProxyUrl, extractProxyEnv, detectProxySettings, and detectSystemProxy", () => {
  assert.equal(maskProxyUrl(null), null);
  assert.equal(maskProxyUrl("   "), null);
  assert.equal(maskProxyUrl("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
  assert.equal(
    maskProxyUrl("http://alice:s3cr3t@proxy.example.com:8080/path"),
    "http://***:***@proxy.example.com:8080/path"
  );
  assert.equal(
    maskProxyUrl("socks5://tokenonly@proxy.example.com:1080"),
    "socks5://***@proxy.example.com:1080"
  );
  assert.equal(
    maskProxyUrl("http://user:p@ss@proxy.example.com:8080"),
    "http://***:***@proxy.example.com:8080"
  );

  const rawEnv = {
    HTTP_PROXY: "http://alice:secretpass@http.example.com:8080",
    https_proxy: "https://bob:otherpass@https.example.com:8443",
    ALL_PROXY: "socks5://127.0.0.1:1080",
    NO_PROXY: "localhost,127.0.0.1",
    UNRELATED: "ignore",
  };
  const extracted = extractProxyEnv(rawEnv);
  assert.deepEqual(extracted, {
    HTTP_PROXY: "http://alice:secretpass@http.example.com:8080",
    https_proxy: "https://bob:otherpass@https.example.com:8443",
    ALL_PROXY: "socks5://127.0.0.1:1080",
    NO_PROXY: "localhost,127.0.0.1",
  });

  const detected = detectProxySettings(rawEnv, { includeSystem: false });
  assert.deepEqual(detected, {
    httpProxy: "http://***:***@http.example.com:8080",
    httpsProxy: "https://***:***@https.example.com:8443",
    allProxy: "socks5://127.0.0.1:1080",
    noProxy: "localhost,127.0.0.1",
    active: true,
    systemProxy: null,
  });

  const empty = detectProxySettings({}, { includeSystem: false });
  assert.deepEqual(empty, {
    httpProxy: null,
    httpsProxy: null,
    allProxy: null,
    noProxy: null,
    active: false,
    systemProxy: null,
  });

  assert.equal(detectSystemProxy("linux"), null);
  const currentSys = detectSystemProxy();
  assert.ok(currentSys === null || (typeof currentSys.server === "string" && currentSys.source === "windows_registry"));
});

test("detectTlsCaConfig inspects configured existing vs missing files and platform system CAs", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const caFile = path.join(root, "corp-ca.pem");
  fs.writeFileSync(caFile, "DUMMY CERT", "utf8");
  const missingCa = path.join(root, "missing-ca.pem");

  const none = detectTlsCaConfig({}, "win32");
  assert.equal(none.configuredCaFile, null);
  assert.equal(none.configuredExists, false);
  assert.deepEqual(none.candidates, []);
  assert.equal(none.warning, null);

  const present = detectTlsCaConfig({ NODE_EXTRA_CA_CERTS: caFile }, "win32");
  assert.equal(present.configuredCaFile, caFile);
  assert.equal(present.configuredExists, true);
  assert.equal(present.warning, null);
  assert.deepEqual(present.candidates, [
    { source: "NODE_EXTRA_CA_CERTS", path: caFile, exists: true },
  ]);

  const missing = detectTlsCaConfig({ NODE_EXTRA_CA_CERTS: missingCa }, "win32");
  assert.equal(missing.configuredCaFile, missingCa);
  assert.equal(missing.configuredExists, false);
  assert.match(missing.warning, /does not exist/);

  const sslOnly = detectTlsCaConfig({ SSL_CERT_FILE: caFile }, "linux");
  assert.equal(sslOnly.configuredCaFile, caFile);
  assert.equal(sslOnly.configuredExists, true);
  assert.match(sslOnly.warning, /NODE_EXTRA_CA_CERTS is unset/);
  assert.ok(sslOnly.candidates.some((c) => c.source === "system"));
});

test("buildEngineEnv passes through proxy vars and validates extraCaCerts", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const caFile = path.join(root, "extra-ca.pem");
  fs.writeFileSync(caFile, "DUMMY CERT", "utf8");
  const missingCa = path.join(root, "missing-ca.pem");
  const ligongPaths = getLigongPaths({ ZCODE_LIGONG_HOME: path.join(root, "lg") });

  const withValidCa = buildEngineEnv({
    baseEnv: {
      HTTP_PROXY: "http://proxy.example.com:8080",
      https_proxy: "https://proxy.example.com:8443",
      ALL_PROXY: "socks5://proxy.example.com:1080",
      NO_PROXY: "localhost",
      no_proxy: "127.0.0.1",
    },
    ligongPaths,
    extraCaCerts: caFile,
  });
  assert.equal(withValidCa.env.HTTP_PROXY, "http://proxy.example.com:8080");
  assert.equal(withValidCa.env.https_proxy, "https://proxy.example.com:8443");
  assert.equal(withValidCa.env.ALL_PROXY, "socks5://proxy.example.com:1080");
  assert.equal(withValidCa.env.NO_PROXY, "localhost");
  assert.equal(withValidCa.env.no_proxy, "127.0.0.1");
  assert.equal(withValidCa.env.NODE_EXTRA_CA_CERTS, path.resolve(caFile));
  assert.equal(withValidCa.warnings.length, 0);

  const withMissingCa = buildEngineEnv({
    baseEnv: {},
    ligongPaths,
    extraCaCerts: missingCa,
  });
  assert.equal(withMissingCa.env.NODE_EXTRA_CA_CERTS, undefined);
  assert.equal(withMissingCa.warnings.length, 1);
  assert.match(withMissingCa.warnings[0], /missing extra CA/);

  const withDirAsCa = buildEngineEnv({
    baseEnv: {},
    ligongPaths,
    extraCaCerts: root,
  });
  assert.equal(withDirAsCa.env.NODE_EXTRA_CA_CERTS, undefined);
  assert.equal(withDirAsCa.warnings.length, 1);
});

test("buildRuntimeDiagnostics returns serializable runtime snapshot", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const diag = buildRuntimeDiagnostics({
    enginePath: path.join(root, "absent.cjs"),
    env: {
      PATH: "",
      HOME: root,
      USERPROFILE: root,
      HTTP_PROXY: "http://u:p@proxy.example.com:8080",
    },
  });
  const roundTripped = JSON.parse(JSON.stringify(diag));
  assert.equal(roundTripped.node.ok, true);
  assert.equal(roundTripped.proxy.active, true);
  assert.equal(roundTripped.proxy.httpProxy, "http://***:***@proxy.example.com:8080");
  assert.equal(roundTripped.tls.configuredCaFile, null);
  assert.equal(roundTripped.platform, process.platform);
  assert.equal(roundTripped.hostNodeVersion, process.versions.node);
});
