import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "./config.js";

export interface ActualSessionApi {
  init(options: { dataDir: string; serverURL: string; password: string }): Promise<unknown>;
  downloadBudget(id: string): Promise<unknown>;
  sync?(): Promise<unknown>;
  shutdown(): Promise<void>;
}

interface WarmSession {
  key: string;
  api: ActualSessionApi;
  lastSyncedAt: number;
  dirty: boolean;
  idleTimer?: NodeJS.Timeout;
}

const DEFAULT_SYNC_INTERVAL_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;

let warmSession: WarmSession | null = null;

export function resolveActualReadCacheDir(configuredDataDir?: string): string {
  const base = configuredDataDir?.trim() || join(paths.data, "actual-cache");
  return `${base.replace(/\/+$/, "")}-read`;
}

export function markActualReadSessionDirty(): void {
  if (warmSession) warmSession.dirty = true;
}

export async function closeActualReadSession(): Promise<void> {
  const current = warmSession;
  warmSession = null;
  if (!current) return;
  if (current.idleTimer) clearTimeout(current.idleTimer);
  await current.api.shutdown().catch(() => undefined);
}

function scheduleIdleClose(session: WarmSession, idleMs: number): void {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (idleMs <= 0) return;
  session.idleTimer = setTimeout(() => {
    if (warmSession === session) {
      void closeActualReadSession();
    }
  }, idleMs);
  session.idleTimer.unref();
}

export async function withActualReadSession<Api extends ActualSessionApi, T>(
  options: {
    serverURL: string;
    budgetId: string;
    password: string;
    dataDir?: string;
    tempPrefix: string;
    loadApi?: () => Promise<Api>;
    useWarmCache?: boolean;
    syncIntervalMs?: number;
    idleTimeoutMs?: number;
    now?: () => number;
  },
  operation: (api: Api) => Promise<T>
): Promise<T> {
  const shouldReuse = options.useWarmCache ?? !options.loadApi;
  if (!shouldReuse) {
    const tempDir = mkdtempSync(join(tmpdir(), options.tempPrefix));
    const api = await (options.loadApi ?? (async () => await import("@actual-app/api") as unknown as Api))();
    let initialized = false;
    try {
      await api.init({ dataDir: tempDir, serverURL: options.serverURL, password: options.password });
      initialized = true;
      await api.downloadBudget(options.budgetId);
      return await operation(api);
    } finally {
      if (initialized) await api.shutdown().catch(() => undefined);
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  const readDir = options.dataDir ? resolveActualReadCacheDir(options.dataDir) : resolveActualReadCacheDir();
  mkdirSync(readDir, { recursive: true });
  const key = `${options.serverURL}|${options.budgetId}|${readDir}`;
  const nowFn = options.now ?? Date.now;
  const syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  if (warmSession && warmSession.key !== key) {
    await closeActualReadSession();
  }

  try {
    if (!warmSession) {
      const api = await (options.loadApi ?? (async () => await import("@actual-app/api") as unknown as Api))();
      await api.init({ dataDir: readDir, serverURL: options.serverURL, password: options.password });
      await api.downloadBudget(options.budgetId);
      warmSession = {
        key,
        api,
        lastSyncedAt: nowFn(),
        dirty: false
      };
    } else if (warmSession.dirty || nowFn() - warmSession.lastSyncedAt >= syncIntervalMs) {
      if (typeof warmSession.api.sync === "function") {
        await warmSession.api.sync();
      } else {
        await warmSession.api.downloadBudget(options.budgetId);
      }
      warmSession.lastSyncedAt = nowFn();
      warmSession.dirty = false;
    }
    scheduleIdleClose(warmSession, idleTimeoutMs);
    return await operation(warmSession.api as Api);
  } catch (error) {
    await closeActualReadSession();
    throw error;
  }
}
