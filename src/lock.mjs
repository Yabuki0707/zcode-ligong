import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readLockMeta(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") return null;
  return parsed;
}

function tryReclaimStaleLock(lockFile, staleMs) {
  let stat;
  try {
    stat = fs.statSync(lockFile);
  } catch {
    return;
  }
  let stale = Date.now() - stat.mtimeMs > staleMs;
  if (!stale) {
    try {
      const meta = readLockMeta(lockFile);
      if (meta && Number.isInteger(meta.pid) && !isProcessAlive(meta.pid)) {
        stale = true;
      }
    } catch {
      if (Date.now() - stat.mtimeMs > 5000) stale = true;
    }
  }
  if (!stale) return;

  const quarantine = `${lockFile}.stale-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.renameSync(lockFile, quarantine);
  } catch {
    return;
  }
  try {
    const meta = readLockMeta(quarantine);
    const reallyStale =
      !meta ||
      !Number.isInteger(meta.pid) ||
      !isProcessAlive(meta.pid) ||
      Date.now() - fs.statSync(quarantine).mtimeMs > staleMs;
    if (!reallyStale) {
      try {
        fs.linkSync(quarantine, lockFile);
      } catch {
        fs.renameSync(quarantine, lockFile);
      }
    }
  } catch {
    try {
      fs.unlinkSync(quarantine);
    } catch {
      return;
    }
    return;
  }
  try {
    fs.unlinkSync(quarantine);
  } catch {
    return;
  }
}

export async function acquireLock(lockFile, { waitMs = 30000, staleMs = 30 * 60 * 1000, pollMs = 150 } = {}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const startedAt = Date.now();
  const token = crypto.randomUUID();

  while (true) {
    let fd = null;
    try {
      fd = fs.openSync(lockFile, "wx", 0o600);
      const meta = {
        pid: process.pid,
        token,
        startedAt: new Date().toISOString(),
        cwd: process.cwd(),
      };
      fs.writeFileSync(fd, JSON.stringify(meta) + "\n", "utf8");
      fs.closeSync(fd);
      fd = null;

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          const current = readLockMeta(lockFile);
          if (current?.token === token) {
            fs.unlinkSync(lockFile);
          }
        } catch {
          return;
        }
      };

      return { release, lockFile, token };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          fd = null;
        }
      }
      if (err?.code !== "EEXIST") throw err;

      tryReclaimStaleLock(lockFile, staleMs);

      if (Date.now() - startedAt >= waitMs) {
        const errTimeout = new Error(
          `Timed out waiting for lock file ${lockFile}. Another zcode-ligong run is active (use --no-lock to bypass).`
        );
        errTimeout.code = "LOCK_TIMEOUT";
        throw errTimeout;
      }

      await sleep(pollMs);
    }
  }
}
