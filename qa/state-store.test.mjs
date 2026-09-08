import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { readJsonFile, StateReadError, writeJsonFileAtomic } from "../core/state-store.mjs";

const implementationUrl = pathToFileURL(join(import.meta.dirname, "..", "aa-impl.mjs")).href;

function tempFileName() {
  return `state-store-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "aa-state-store-"));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Any leftover file matching the module own temp-file naming convention.
function ownTempFilesIn(dir) {
  return readdirSync(dir).filter(name => name.startsWith(".state-store-") && name.endsWith(".tmp"));
}

// --- core/state-store.mjs unit tests ---

test("readJsonFile yields the default for a missing file without touching disk", () => {
  withTempDir(dir => {
    const path = join(dir, tempFileName() + ".json");
    assert.deepEqual(readJsonFile(path, () => ({ tasks: {} })), { tasks: {} });
    assert.equal(existsSync(path), false);
  });
});

test("readJsonFile parses an existing valid file", () => {
  withTempDir(dir => {
    const path = join(dir, tempFileName() + ".json");
    writeFileSync(path, JSON.stringify({ tasks: { a: 1 } }), "utf8");
    assert.deepEqual(readJsonFile(path, () => ({ tasks: {} })), { tasks: { a: 1 } });
  });
});

test("readJsonFile throws StateReadError on an existing corrupt file instead of defaulting", () => {
  withTempDir(dir => {
    const path = join(dir, tempFileName() + ".json");
    writeFileSync(path, "{ not valid json", "utf8");
    assert.throws(() => readJsonFile(path, () => ({ tasks: {} })), StateReadError);
    assert.equal(readFileSync(path, "utf8"), "{ not valid json");
  });
});

test("readJsonFile distinguishes unreadable permission error (EACCES) from missing file (ENOENT)", async () => {
  const fsMod = await import("node:fs");
  withTempDir(dir => {
    const path = join(dir, tempFileName() + ".json");
    const permissionErrFs = {
      ...fsMod,
      readFileSync: () => {
        const err = new Error("permission denied");
        err.code = "EACCES";
        throw err;
      },
    };

    assert.throws(
      () => readJsonFile(path, () => ({ default: true }), { fs: permissionErrFs }),
      StateReadError,
    );
  });
});

test("writeJsonFileAtomic writes valid, readable JSON and leaves no stray temp file", () => {
  withTempDir(dir => {
    const path = join(dir, tempFileName() + ".json");
    writeJsonFileAtomic(path, { tasks: { a: 1 } });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { tasks: { a: 1 } });
    assert.deepEqual(ownTempFilesIn(dir), []);
  });
});

test("writeJsonFileAtomic handles partial multibyte writes correctly", async () => {
  const fsMod = await import("node:fs");
  withTempDir(dir => {
    const path = join(dir, tempFileName() + ".json");
    const data = { message: "안녕하세요 🚀 World!" };

    const partialFs = {
      ...fsMod,
      writeSync: (fd, buf, offset, length) => {
        const chunk = Math.min(3, length);
        return fsMod.writeSync(fd, buf, offset, chunk);
      },
    };

    writeJsonFileAtomic(path, data, { fs: partialFs });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), data);
    assert.deepEqual(ownTempFilesIn(dir), []);
  });
});

test("writeJsonFileAtomic throws and preserves destination when writeSync makes zero progress", async () => {
  const fsMod = await import("node:fs");
  withTempDir(dir => {
    const path = join(dir, tempFileName() + ".json");
    writeFileSync(path, JSON.stringify({ tasks: { existing: true } }), "utf8");

    const zeroProgressFs = {
      ...fsMod,
      writeSync: () => 0,
    };

    assert.throws(
      () => writeJsonFileAtomic(path, { tasks: { new: true } }, { fs: zeroProgressFs }),
      /made no progress/,
    );
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { tasks: { existing: true } });
    assert.deepEqual(ownTempFilesIn(dir), []);
  });
});

test("writeJsonFileAtomic preserves destination and cleans up temp file on fsync failure", async () => {
  const fsMod = await import("node:fs");
  withTempDir(dir => {
    const path = join(dir, tempFileName() + ".json");
    writeFileSync(path, JSON.stringify({ tasks: { existing: true } }), "utf8");

    const failingFsyncFs = {
      ...fsMod,
      fsyncSync: () => { throw new Error("simulated fsync failure"); },
    };

    assert.throws(
      () => writeJsonFileAtomic(path, { tasks: { new: true } }, { fs: failingFsyncFs }),
      /simulated fsync failure/,
    );
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { tasks: { existing: true } });
    assert.deepEqual(ownTempFilesIn(dir), []);
  });
});

test("writeJsonFileAtomic does not clean up existing temp file if openSync fails with EEXIST", async () => {
  const fsMod = await import("node:fs");
  withTempDir(dir => {
    const path = join(dir, tempFileName() + ".json");
    const preExistingTemp = join(dir, ".state-store-existing.tmp");
    writeFileSync(preExistingTemp, "pre-existing content", "utf8");

    const eexistFs = {
      ...fsMod,
      openSync: () => {
        const err = new Error("file already exists");
        err.code = "EEXIST";
        throw err;
      },
    };

    assert.throws(
      () => writeJsonFileAtomic(path, { tasks: { new: true } }, { fs: eexistFs }),
      err => err.code === "EEXIST",
    );
    assert.equal(readFileSync(preExistingTemp, "utf8"), "pre-existing content");
  });
});

test("writeJsonFileAtomic preserves the existing destination and cleans up only its own temp file on rename failure", async () => {
  const fsMod = await import("node:fs");
  withTempDir(dir => {
    const path = join(dir, tempFileName() + ".json");
    writeFileSync(path, JSON.stringify({ tasks: { existing: true } }), "utf8");

    const otherProcessTemp = join(dir, ".state-store-someoneelse.tmp");
    writeFileSync(otherProcessTemp, "not mine", "utf8");

    const failingFs = {
      existsSync: fsMod.existsSync,
      readFileSync: fsMod.readFileSync,
      openSync: fsMod.openSync,
      writeSync: fsMod.writeSync,
      fsyncSync: fsMod.fsyncSync,
      closeSync: fsMod.closeSync,
      renameSync: () => { throw new Error("simulated rename failure"); },
      rmSync: fsMod.rmSync,
    };

    assert.throws(
      () => writeJsonFileAtomic(path, { tasks: { added: true } }, { fs: failingFs }),
      /simulated rename failure/,
    );

    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { tasks: { existing: true } });
    assert.deepEqual(ownTempFilesIn(dir), [".state-store-someoneelse.tmp"]);
    assert.equal(readFileSync(otherProcessTemp, "utf8"), "not mine");
  });
});

// --- aa-impl.mjs persistence integration tests ---

function minimalConfig() {
  return {
    version: 2,
    entry: "pm",
    agents: {
      pm: { role: "orchestrator", delegates_to: ["worker"], chain: [{ vendor: "claude" }] },
      worker: { role: "worker", chain: [{ vendor: "codex", model: "gpt-5.6-terra" }] },
    },
  };
}

async function withImpl(run) {
  const root = mkdtempSync(join(tmpdir(), "aa-state-store-impl-"));
  const configPath = join(root, "aa.config.jsonc");
  const statePath = join(root, "state.json");
  writeFileSync(configPath, `// fixture\n${JSON.stringify(minimalConfig(), null, 2)}`, "utf8");

  const previousConfig = process.env.AA_CONFIG;
  const previousState = process.env.AA_STATE;
  process.env.AA_CONFIG = configPath;
  process.env.AA_STATE = statePath;
  try {
    const impl = await import(`${implementationUrl}?state-store=${Date.now()}-${Math.random()}`);
    await run(impl, statePath, root);
  } finally {
    if (previousConfig === undefined) delete process.env.AA_CONFIG;
    else process.env.AA_CONFIG = previousConfig;
    if (previousState === undefined) delete process.env.AA_STATE;
    else process.env.AA_STATE = previousState;
    rmSync(root, { recursive: true, force: true });
  }
}

test("updateState initializes state from scratch when no file exists yet", { concurrency: false }, async () => {
  await withImpl(async ({ updateTaskState }, statePath) => {
    assert.equal(existsSync(statePath), false);
    updateTaskState("first-task", { status: "RUNNING" });
    const onDisk = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(onDisk.tasks["first-task"].status, "RUNNING");
    assert.ok(onDisk.agents["worker::codex::gpt-5.6-terra"], "configured agent state should be seeded on first write");
  });
});

test("updateState fails explicitly on a corrupt existing state file and never overwrites it", { concurrency: false }, async () => {
  await withImpl(async ({ updateTaskState }, statePath) => {
    writeFileSync(statePath, "{ this is not json", "utf8");
    assert.throws(() => updateTaskState("some-task", { status: "DONE" }));
    assert.equal(readFileSync(statePath, "utf8"), "{ this is not json");
  });
});

test("concurrent cross-process updateTaskState calls serialize without corrupting or losing state", { concurrency: false }, async () => {
  await withImpl(async (_impl, statePath, root) => {
    const configPath = join(root, "aa.config.jsonc");

    function runChild(taskId) {
      return new Promise((resolve, reject) => {
        const script = `
          import { updateTaskState } from ${JSON.stringify(implementationUrl)};
          updateTaskState(${JSON.stringify(taskId)}, { status: "DONE" });
        `;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          env: { ...process.env, AA_CONFIG: configPath, AA_STATE: statePath },
        });
        let stderr = "";
        child.stderr.on("data", chunk => { stderr += chunk; });
        child.on("error", reject);
        child.on("exit", code => {
          if (code === 0) resolve();
          else reject(new Error(`child for ${taskId} exited ${code}: ${stderr}`));
        });
      });
    }

    const taskIds = ["task-a", "task-b", "task-c"];
    await Promise.all(taskIds.map(runChild));

    const onDisk = JSON.parse(readFileSync(statePath, "utf8"));
    for (const taskId of taskIds) {
      assert.equal(onDisk.tasks[taskId] && onDisk.tasks[taskId].status, "DONE", `${taskId} should be persisted`);
    }
    assert.equal(existsSync(`${statePath}.lock`), false);
    assert.deepEqual(ownTempFilesIn(root), []);
  });
});
