import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeActualReadSession,
  markActualReadSessionDirty,
  withActualReadSession
} from "./actual-session.js";

test("warm Actual read session reuses initialized budget and syncs only after interval or dirty", async () => {
  const root = mkdtempSync(join(tmpdir(), "actual-session-test-"));
  const calls: string[] = [];
  let clock = 1_000;
  const fakeApi = {
    async init(opts: { dataDir: string }) { calls.push(`init:${opts.dataDir.endsWith("-read")}`); },
    async downloadBudget(id: string) { calls.push(`download:${id}`); },
    async sync() { calls.push("sync"); },
    async shutdown() { calls.push("shutdown"); },
    async ping() { return "ok"; }
  };

  try {
    const base = {
      serverURL: "http://actual",
      budgetId: "b1",
      password: "pw",
      dataDir: join(root, "cache"),
      tempPrefix: "unused-",
      useWarmCache: true,
      loadApi: async () => fakeApi,
      syncIntervalMs: 30_000,
      idleTimeoutMs: 0,
      now: () => clock
    };

    assert.equal(await withActualReadSession(base, (api) => api.ping()), "ok");
    // Second call within 30s -> no init, no download, no sync
    clock += 5_000;
    assert.equal(await withActualReadSession(base, (api) => api.ping()), "ok");
    // Third call after 30s -> incremental sync only
    clock += 31_000;
    assert.equal(await withActualReadSession(base, (api) => api.ping()), "ok");
    // Marked dirty -> syncs immediately even within 30s
    markActualReadSessionDirty();
    clock += 1_000;
    assert.equal(await withActualReadSession(base, (api) => api.ping()), "ok");

    await closeActualReadSession();
    assert.deepEqual(calls, [
      "init:true",
      "download:b1",
      "sync",
      "sync",
      "shutdown"
    ]);
  } finally {
    await closeActualReadSession();
    rmSync(root, { recursive: true, force: true });
    rmSync(join(root, "cache-read"), { recursive: true, force: true });
  }
});

test("warm Actual read session shuts down and recovers cleanly on error", async () => {
  const root = mkdtempSync(join(tmpdir(), "actual-session-err-"));
  const calls: string[] = [];
  const fakeApi = {
    async init() { calls.push("init"); },
    async downloadBudget() { calls.push("download"); },
    async sync() { calls.push("sync"); },
    async shutdown() { calls.push("shutdown"); }
  };
  try {
    const base = {
      serverURL: "http://actual",
      budgetId: "b1",
      password: "pw",
      dataDir: join(root, "cache"),
      tempPrefix: "unused-",
      useWarmCache: true,
      loadApi: async () => fakeApi,
      idleTimeoutMs: 0
    };
    await assert.rejects(
      () => withActualReadSession(base, async () => { throw new Error("boom"); }),
      /boom/
    );
    await withActualReadSession(base, async () => "recovered");
    await closeActualReadSession();
    assert.deepEqual(calls, ["init", "download", "shutdown", "init", "download", "shutdown"]);
  } finally {
    await closeActualReadSession();
    rmSync(root, { recursive: true, force: true });
    rmSync(join(root, "cache-read"), { recursive: true, force: true });
  }
});
