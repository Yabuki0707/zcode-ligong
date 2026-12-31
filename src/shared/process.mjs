import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function getProcessStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeIdx = stat.lastIndexOf(")");
      if (closeIdx === -1) return null;
      const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
      const ticks = fields[19];
      return ticks && /^\d+$/.test(ticks) ? `linux:${ticks}` : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "win32") {
    try {
      const res = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        { encoding: "utf8", windowsHide: true, timeout: 4000 }
      );
      if (res.status !== 0) return null;
      const ticks = String(res.stdout || "").trim();
      return /^\d+$/.test(ticks) ? `win32:${ticks}` : null;
    } catch {
      return null;
    }
  }
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (res.status !== 0) return null;
    const text = String(res.stdout || "").trim();
    return text ? `posix:${text}` : null;
  } catch {
    return null;
  }
}

export function sleepSync(ms) {
  const view = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(view, 0, 0, ms);
}

function sendPosixSignal(pid, signal, fallbackKill) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      if (typeof fallbackKill === "function") {
        fallbackKill(signal);
      } else {
        process.kill(pid, signal);
      }
      return true;
    } catch {
      return false;
    }
  }
}

export function terminatePidTreeSync(pid, { graceMs = 500, pollMs = 50 } = {}) {
  if (!isPidAlive(pid)) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        return;
      }
    }
    return;
  }

  if (!sendPosixSignal(pid, "SIGTERM")) return;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    sleepSync(pollMs);
  }
  if (isPidAlive(pid)) {
    sendPosixSignal(pid, "SIGKILL");
  }
}

export function killChildProcessTreeFireAndForget(child, { graceMs = 500 } = {}) {
  if (!child || !child.pid) return;
  const pid = child.pid;
  const fallbackKill = (signal) => child.kill(signal);

  if (process.platform === "win32") {
    const res = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    if (res.status !== 0 && !child.killed) {
      try {
        child.kill("SIGKILL");
      } catch {
        return;
      }
    }
    return;
  }

  if (!sendPosixSignal(pid, "SIGTERM", fallbackKill)) return;
  const forceTimer = setTimeout(() => {
    sendPosixSignal(pid, "SIGKILL", fallbackKill);
  }, graceMs);
  if (typeof forceTimer.unref === "function") forceTimer.unref();
}

export function killChildProcessTree(
  child,
  { supervised = false, jobHealthy = true, waitMs = 2500, escalationMs = 1500 } = {}
) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  const pid = child.pid;
  if (!pid) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    let killEscalation = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      resolve();
    };
    const timer = setTimeout(done, waitMs);
    child.once("close", done);

    if (process.platform === "win32") {
      if (supervised && jobHealthy) {
        try {
          child.kill("SIGKILL");
        } catch {
          done();
        }
        return;
      }
      try {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => {
          try {
            child.kill("SIGKILL");
          } catch {
            done();
          }
        });
        killer.on("close", () => setTimeout(done, 50));
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          done();
        }
      }
      return;
    }

    const fallbackKill = (signal) => child.kill(signal);
    if (!sendPosixSignal(pid, "SIGTERM", fallbackKill)) {
      done();
      return;
    }
    killEscalation = setTimeout(() => {
      if (!sendPosixSignal(pid, "SIGKILL", fallbackKill)) {
        done();
      }
    }, escalationMs);
  });
}
