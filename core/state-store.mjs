// core/state-store.mjs — atomic JSON file storage boundary.
//
// Extracted from aa-impl.mjs's saveState/updateState/loadStateUnlocked so
// state persistence has exactly one place that guarantees:
//   1. Writes are atomic: payload goes to a same-directory unique temp file,
//      fsync'd and closed, then renamed onto the destination. A crash or
//      failure mid-write leaves the destination untouched, because the
//      destination is only replaced by the final rename.
//   2. A missing file is a legitimate "no state yet" and yields the caller's
//      default.
//   3. An existing-but-corrupt/unreadable file is a hard failure surfaced to
//      the caller as a StateReadError. It is never silently swallowed into an
//      empty default — that empty default previously got written straight
//      back over the real file by the caller, silently erasing tasks.
//
// The optional `{ fs }` override on both functions exists solely so tests can
// inject failing fs primitives (e.g. a renameSync that throws) to verify the
// atomic-preservation and cleanup-only-own-temp guarantees deterministically,
// without depending on OS-specific failure conditions. Production callers
// never pass it; the real node:fs implementations are the default.
import * as nodeFs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

const defaultFs = {
  existsSync: nodeFs.existsSync,
  readFileSync: nodeFs.readFileSync,
  openSync: nodeFs.openSync,
  writeSync: nodeFs.writeSync,
  fsyncSync: nodeFs.fsyncSync,
  closeSync: nodeFs.closeSync,
  renameSync: nodeFs.renameSync,
  rmSync: nodeFs.rmSync,
};

export class StateReadError extends Error {
  constructor(path, cause) {
    super(`state-store: failed to read existing file '${path}': ${cause.message}`);
    this.name = 'StateReadError';
    this.path = path;
    this.cause = cause;
  }
}

// Reads and JSON-parses `path`. Missing file -> defaultValue (or the result
// of calling it, if it's a function) — that's a legitimate first-run state.
// An existing file that can't be read or doesn't parse -> throws
// StateReadError. Callers must not catch this and fall back to a default,
// or they reintroduce the silent-truncation bug this module exists to fix.
export function readJsonFile(path, defaultValue, { fs = defaultFs } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(path, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return typeof defaultValue === 'function' ? defaultValue() : defaultValue;
    }
    throw new StateReadError(path, e);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new StateReadError(path, e);
  }
}

// Serializes `data` and atomically replaces `path` with it. On any failure
// (serialization, temp-file write, fsync, or rename), the destination file is
// left completely untouched, and only the temp file this call created is
// cleaned up — never another process's in-flight temp file.
export function writeJsonFileAtomic(path, data, { fs = defaultFs } = {}) {
  const dir = dirname(path);
  const tempPath = join(dir, `.state-store-${randomBytes(8).toString('hex')}.tmp`);
  const payload = JSON.stringify(data, null, 2);
  const buf = Buffer.from(payload, 'utf8');
  let fd;
  let tempCreated = false;
  try {
    fd = fs.openSync(tempPath, 'wx');
    tempCreated = true;

    let bytesWritten = 0;
    while (bytesWritten < buf.length) {
      const written = fs.writeSync(fd, buf, bytesWritten, buf.length - bytesWritten);
      if (typeof written !== 'number' || written <= 0) {
        throw new Error(`writeSync made no progress (${written} bytes written)`);
      }
      bytesWritten += written;
    }

    fs.fsyncSync(fd);
    const closingFd = fd;
    fd = undefined;
    fs.closeSync(closingFd);
    fs.renameSync(tempPath, path);
  } catch (e) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed or never opened */ }
    }
    if (tempCreated) {
      try { fs.rmSync(tempPath, { force: true }); } catch { /* best-effort cleanup of our own temp only */ }
    }
    throw e;
  }
}
