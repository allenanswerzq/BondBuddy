/** Single-owner guard for the file-authoring work root.
 *
 * The retention inventory treats every attempt directory that this process did
 * not create as retained work and stops claiming runs. A second worker that
 * shares the same root therefore stalls silently for as long as the first one
 * is busy. This guard turns that misconfiguration into a loud startup error. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';

export const WORK_ROOT_OWNER_STALE_MS = 60_000;
export type WorkRootOwnerRecord = { v: 1; token: string; worker_id: string; host: string; pid: number; heartbeat_at: string };
export type WorkRootOwner = { readonly path: string; readonly token: string; refresh(): Promise<'owned' | 'conflict'>; release(): Promise<void> };
type Options = { workerId: string; staleMs?: number; waitMs?: number; pollMs?: number; now?: () => number;
  pidAlive?: (pid: number) => boolean; host?: string; pid?: number; log?: (event: Record<string, unknown>) => void };

export function workRootOwnerPath(root: string) { return resolve(root) + '.owner.json'; }

const defaultPidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

async function readOwner(path: string): Promise<WorkRootOwnerRecord | null> {
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  try {
    const value = JSON.parse(text) as WorkRootOwnerRecord;
    if (value && value.v === 1 && typeof value.token === 'string' && typeof value.host === 'string'
      && Number.isSafeInteger(value.pid) && typeof value.heartbeat_at === 'string' && Number.isFinite(Date.parse(value.heartbeat_at))) return value;
  } catch { /* a torn or foreign file is treated as stale */ }
  return null;
}

export function workRootSharedMessage(root: string, other: WorkRootOwnerRecord) {
  return 'AUTHORING_WORK_ROOT_SHARED: ' + root + ' is owned by live worker ' + (other.worker_id || 'unknown') + ' on host ' + other.host
    + ' (pid ' + other.pid + '). Each authoring worker process needs its own file-authoring work root; set BB_FILE_AUTHORING_WORK_ROOT '
    + '(or BB_PARSE_STAGING_DIR / a separate volume) per worker. A shared root makes workers skip all claims while another worker is busy.';
}

/** Take ownership, waiting up to waitMs for a previous owner's heartbeat to go stale. */
export async function acquireWorkRootOwner(root: string, options: Options): Promise<WorkRootOwner> {
  const path = workRootOwnerPath(root);
  const now = options.now ?? Date.now, staleMs = options.staleMs ?? WORK_ROOT_OWNER_STALE_MS;
  const waitMs = options.waitMs ?? staleMs + 15_000, pollMs = options.pollMs ?? 2_000;
  const host = options.host ?? hostname(), pid = options.pid ?? process.pid, pidAlive = options.pidAlive ?? defaultPidAlive;
  const token = randomUUID();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const write = async () => {
    const record: WorkRootOwnerRecord = { v: 1, token, worker_id: options.workerId, host, pid, heartbeat_at: new Date(now()).toISOString() };
    const tmp = path + '.' + token + '.tmp';
    await writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
    await rename(tmp, path);
  };
  // A predecessor on this host whose process is gone (or a restarted container
  // that reuses the same pid) cannot still be using the root.
  const free = (other: WorkRootOwnerRecord | null) => !other || other.token === token
    || now() - Date.parse(other.heartbeat_at) > staleMs
    || other.host === host && (other.pid === pid || !pidAlive(other.pid));
  const deadline = now() + waitMs;
  let announced = false;
  for (;;) {
    const other = await readOwner(path);
    if (free(other)) break;
    if (now() >= deadline) throw new Error(workRootSharedMessage(resolve(root), other!));
    if (!announced) {
      announced = true;
      options.log?.({ kind: 'authoring_work_root', outcome: 'waiting_for_owner', root: resolve(root), owner_worker_id: other!.worker_id, owner_host: other!.host });
    }
    await new Promise(r => setTimeout(r, pollMs));
  }
  await write();
  // Two starters can race on an empty root; the last rename wins and the loser must not proceed.
  const check = await readOwner(path);
  if (check?.token !== token) throw new Error(workRootSharedMessage(resolve(root), check ?? { v: 1, token: '', worker_id: 'unknown', host: 'unknown', pid: 0, heartbeat_at: '' }));
  return {
    path, token,
    async refresh() {
      const current = await readOwner(path);
      if (current && current.token !== token && now() - Date.parse(current.heartbeat_at) <= staleMs) return 'conflict';
      await write();
      return 'owned';
    },
    async release() {
      const current = await readOwner(path).catch(() => null);
      if (current?.token !== token) return;
      const tmp = path + '.' + token + '.tmp';
      await writeFile(tmp, JSON.stringify({ ...current, heartbeat_at: new Date(0).toISOString() }), { mode: 0o600 });
      await rename(tmp, path);
    },
  };
}
