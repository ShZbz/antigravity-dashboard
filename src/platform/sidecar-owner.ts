// A newer host sidecar supersedes old instances without killing arbitrary PIDs.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../shared/atomic-fs.ts';
import { isPidAlive, withFileLock } from '../shared/file-lock.ts';
import { isErrnoCode } from '../shared/runtime-utils.ts';

export interface SidecarOwnerRecord {
  pid: number;
  startedAt: number;
  token: string;
  ipcPort?: number;
}

export interface SidecarOwnerOptions {
  pid?: number;
  startedAt?: number;
  token?: string;
  interval?: number;
  ownerCacheTtlMs?: number;
  now?: () => number;
  isAlive?: (pid: number) => boolean;
}

interface UnrefableTimer {
  unref?: () => void;
}

export function isValidOwnerRecord(record: unknown): record is SidecarOwnerRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const candidate = record as Partial<SidecarOwnerRecord>;
  if (
    candidate.ipcPort !== undefined &&
    (typeof candidate.ipcPort !== 'number' ||
      !Number.isSafeInteger(candidate.ipcPort) ||
      candidate.ipcPort <= 0 ||
      candidate.ipcPort > 65535)
  ) {
    return false;
  }
  return (
    typeof candidate.pid === 'number' &&
    Number.isSafeInteger(candidate.pid) &&
    candidate.pid > 0 &&
    typeof candidate.startedAt === 'number' &&
    Number.isFinite(candidate.startedAt) &&
    typeof candidate.token === 'string' &&
    candidate.token.length > 0
  );
}

/**
 * Read and validate the active-sidecar marker for a data directory, returning `null` if absent or invalid.
 */
export async function readActiveSidecarRecord(dataDir: string): Promise<SidecarOwnerRecord | null> {
  try {
    const parsed = JSON.parse(await readFile(join(dataDir, 'active-sidecar.json'), 'utf8')) as unknown;
    return isValidOwnerRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isNewerOwner(a: SidecarOwnerRecord, b: SidecarOwnerRecord): boolean {
  return a.startedAt > b.startedAt || (a.startedAt === b.startedAt && a.token > b.token);
}

/**
 * Coordinates single-active-sidecar ownership across concurrent process startups.
 */
export class SidecarOwner {
  file: string;
  data: string;
  pid: number;
  startedAt: number;
  token: string;
  ipcPort: number | undefined;
  interval: number;
  ownerCacheTtlMs: number;
  now: () => number;
  running: boolean;
  isAlive: (pid: number) => boolean;
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastOwnerCheckAt = 0;
  private lastOwnerResult = false;
  private pendingOwnerCheck: Promise<boolean> | null = null;

  constructor(
    data: string,
    {
      pid = process.pid,
      startedAt = Math.floor(Date.now() - process.uptime() * 1000),
      token = randomUUID(),
      interval = 2000,
      ownerCacheTtlMs = 1500,
      now = Date.now,
      isAlive = isPidAlive,
    }: SidecarOwnerOptions = {},
  ) {
    this.file = join(data, 'active-sidecar.json');
    this.data = data;
    this.pid = pid;
    this.startedAt = startedAt;
    this.token = token;
    this.ipcPort = undefined;
    this.interval = interval;
    this.ownerCacheTtlMs = Math.max(0, ownerCacheTtlMs);
    this.now = now;
    this.running = false;
    this.isAlive = isAlive;
    this.timer = undefined;
  }

  /**
   * Read the current active-sidecar ownership marker from disk.
   */
  async read(): Promise<SidecarOwnerRecord> {
    return JSON.parse(await readFile(this.file, 'utf8')) as SidecarOwnerRecord;
  }

  /**
   * Check whether this instance is currently running and still holds the ownership marker.
   * Uses a short TTL cache (default 1.5s) to avoid repeated disk reads across CDP events and ticks.
   */
  async isOwner(options?: { fresh?: boolean }): Promise<boolean> {
    if (!this.running) {
      this.lastOwnerCheckAt = 0;
      this.lastOwnerResult = false;
      return false;
    }
    const fresh = options?.fresh === true;
    const ttl = this.ownerCacheTtlMs;
    if (!fresh && ttl > 0 && this.lastOwnerCheckAt > 0 && this.now() - this.lastOwnerCheckAt < ttl) {
      return this.lastOwnerResult;
    }
    if (!fresh && this.pendingOwnerCheck) return this.pendingOwnerCheck;
    let check!: Promise<boolean>;
    check = (async () => {
      try {
        const owner = await this.read();
        const ok = this.running && owner.pid === this.pid && owner.token === this.token;
        this.lastOwnerCheckAt = this.now();
        this.lastOwnerResult = ok;
        return ok;
      } catch {
        this.lastOwnerCheckAt = this.now();
        this.lastOwnerResult = false;
        return false;
      } finally {
        if (this.pendingOwnerCheck === check) this.pendingOwnerCheck = null;
      }
    })();
    if (!fresh) this.pendingOwnerCheck = check;
    return check;
  }

  /**
   * Attempt to claim sidecar ownership unless a live newer instance already owns it.
   */
  async claim(): Promise<boolean> {
    mkdirSync(this.data, { recursive: true });
    const claimed = await withFileLock<boolean>(
      `${this.file}.lock`,
      () => {
        const record: SidecarOwnerRecord = {
          pid: this.pid,
          startedAt: this.startedAt,
          token: this.token,
          ...(this.ipcPort !== undefined ? { ipcPort: this.ipcPort } : {}),
        };
        try {
          const prior = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
          // Serialize claims so concurrent SDK startups always select the newest.
          if (
            isValidOwnerRecord(prior) &&
            isNewerOwner(prior, record) &&
            this.isAlive(prior.pid)
          ) {
            return false;
          }
        } catch (error) {
          if (!isErrnoCode(error, 'ENOENT') && !(error instanceof SyntaxError)) {
            throw error;
          }
        }
        atomicWriteFileSync(this.file, `${JSON.stringify(record)}\n`, { ensureDir: false, mode: 0o600 });
        return true;
      },
      {
        pid: process.pid,
        token: this.token,
        timeoutMessage: 'Sidecar ownership claim timed out',
        isAlive: isPidAlive,
        ensureDir: false,
      },
    );
    if (!claimed) return false;
    this.running = true;
    this.lastOwnerCheckAt = 0;
    this.lastOwnerResult = false;
    try {
      const owner = await this.read();
      return owner.pid === this.pid && owner.token === this.token;
    } catch {
      return false;
    }
  }

  /**
   * Persist the loopback IPC port into `active-sidecar.json` while verifying this instance still owns it.
   */
  async setIpcPort(port: number | null): Promise<boolean> {
    if (!this.running) return false;
    if (port !== null && (!Number.isSafeInteger(port) || port <= 0 || port > 65535)) {
      throw new Error('Invalid IPC port');
    }
    mkdirSync(this.data, { recursive: true });
    const updated = await withFileLock<boolean>(
      `${this.file}.lock`,
      () => {
        let prior: unknown;
        try {
          prior = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
        } catch {
          return false;
        }
        if (!isValidOwnerRecord(prior) || prior.pid !== this.pid || prior.token !== this.token) {
          return false;
        }
        const record: SidecarOwnerRecord = {
          pid: this.pid,
          startedAt: this.startedAt,
          token: this.token,
          ...(port !== null ? { ipcPort: port } : {}),
        };
        atomicWriteFileSync(this.file, `${JSON.stringify(record)}\n`, { ensureDir: false, mode: 0o600 });
        return true;
      },
      {
        pid: process.pid,
        token: this.token,
        timeoutMessage: 'Sidecar ownership IPC port update timed out',
        isAlive: isPidAlive,
        ensureDir: false,
      },
    );
    if (updated) {
      this.ipcPort = port ?? undefined;
      return true;
    }
    this.lastOwnerCheckAt = 0;
    this.lastOwnerResult = false;
    return false;
  }

  /**
   * Poll ownership periodically and invoke `onLost` once when superseded.
   */
  watch(onLost: () => void | Promise<void>): void {
    let checking = false;
    this.timer = setInterval(() => {
      if (checking || !this.running) return;
      checking = true;
      void (async () => {
        try {
          if (!(await this.isOwner({ fresh: true }))) {
            this.stop();
            await onLost();
          }
        } finally {
          checking = false;
        }
      })();
    }, this.interval);
    (this.timer as UnrefableTimer | undefined)?.unref?.();
  }

  /**
   * Stop watching ownership without deleting the marker (a newer claim replaces it atomically).
   */
  stop(): void {
    this.running = false;
    this.lastOwnerCheckAt = 0;
    this.lastOwnerResult = false;
    this.pendingOwnerCheck = null;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
