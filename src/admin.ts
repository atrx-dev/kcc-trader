import { recordCollection, STALE_PRIVATE_MS, syncLists, type CollectionStats } from "./lists.ts";
import { isSpare, ownsCard, readOwned, type OwnedResponse, type SyncedProfile } from "./owned.ts";
import { addSsArtwork, readCatalog, removeKey, writeKey } from "./sync.ts";
import { cardKey } from "./types.ts";

/** Discord ids allowed to open the admin panel. */
const ADMINS = new Set(["204699700316602369"]);

const JOB_KEY = "profile-sync";
const LOCK_KEY = "profile-sync-lock";
const LOCK_MS = 120_000;
const FAILURE_LIMIT = 20;
const SYNC_EVERY_MS = 12 * 60 * 60 * 1000;
const PASSES_PER_STEP = 4;

export function isAdmin(user: { id: string } | null): boolean {
  return user !== null && ADMINS.has(user.id);
}

export interface AdminEnv {
  CARDS: KVNamespace;
  DB: D1Database;
}

export interface ProfileFailure {
  name: string;
  reason: string;
}

export interface ProfileSyncProgress {
  status: "idle" | "running" | "done";
  total: number;
  index: number;
  updated: number;
  private: number;
  missing: number;
  failed: number;
  current: string | null;
  last: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  locked: boolean;
  failures: ProfileFailure[];
}

interface ProfileTrader {
  id: string;
  profileId: string;
  name: string;
}

interface ProfileJob {
  traders: ProfileTrader[];
  index: number;
  updated: number;
  private: number;
  missing: number;
  failed: number;
  startedAt: string;
  finishedAt: string | null;
  last: string | null;
  failures: ProfileFailure[];
}

const IDLE: ProfileSyncProgress = {
  status: "idle",
  total: 0,
  index: 0,
  updated: 0,
  private: 0,
  missing: 0,
  failed: 0,
  current: null,
  last: null,
  startedAt: null,
  finishedAt: null,
  locked: false,
  failures: [],
};

export async function profileSyncStatus(env: AdminEnv): Promise<ProfileSyncProgress> {
  const job = await env.CARDS.get<ProfileJob>(JOB_KEY, "json");
  if (!job) return IDLE;
  return progressOf(job, await lockHeld(env));
}

export async function stepScheduledProfileSync(env: AdminEnv): Promise<ProfileSyncProgress> {
  const job = await env.CARDS.get<ProfileJob>(JOB_KEY, "json");
  if (job && !job.finishedAt) return stepProfileSync(env, false);
  if (job?.finishedAt && Date.now() - Date.parse(job.finishedAt) < SYNC_EVERY_MS) {
    return progressOf(job, await lockHeld(env));
  }
  return stepProfileSync(env, true, { activeOnly: true });
}

export async function stepProfileSync(
  env: AdminEnv,
  restart: boolean,
  options?: { activeOnly?: boolean },
): Promise<ProfileSyncProgress> {
  if (await lockHeld(env)) {
    const job = await env.CARDS.get<ProfileJob>(JOB_KEY, "json");
    return job ? progressOf(job, true) : { ...IDLE, locked: true };
  }
  const lockedAt = Date.now();
  await writeKey(env, LOCK_KEY, String(lockedAt), { expirationTtl: 120 });
  try {
    let job = await env.CARDS.get<ProfileJob>(JOB_KEY, "json");
    if (restart || !job) job = await freshJob(env, options?.activeOnly === true);
    else if (job.finishedAt) return progressOf(job, false);
    if (job.index >= job.traders.length) {
      job.finishedAt = job.finishedAt ?? new Date().toISOString();
      await writeKey(env, JOB_KEY, JSON.stringify(job));
      return progressOf(job, false);
    }
    const trader = job.traders[job.index];
    if (!trader) {
      job.finishedAt = new Date().toISOString();
      await writeKey(env, JOB_KEY, JSON.stringify(job));
      return progressOf(job, false);
    }
    try {
      const outcome = await refreshTrader(env, trader);
      if (outcome === "incomplete") {
        job.last = trader.name;
        await writeKey(env, JOB_KEY, JSON.stringify(job));
        return progressOf(job, false);
      }
      job[outcome] += 1;
    } catch (error) {
      job.failed += 1;
      if (job.failures.length < FAILURE_LIMIT) {
        const reason = error instanceof Error ? error.message : "Could not sync this collection";
        job.failures.push({ name: trader.name, reason: reason.slice(0, 180) });
      }
    }
    job.last = trader.name;
    job.index += 1;
    if (job.index >= job.traders.length) job.finishedAt = new Date().toISOString();
    await writeKey(env, JOB_KEY, JSON.stringify(job));
    return progressOf(job, false);
  } finally {
    // KV allows one write per key per second; fast traders need a gap before delete.
    const wait = Math.max(0, 1_100 - (Date.now() - lockedAt));
    if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait));
    try {
      await removeKey(env, LOCK_KEY);
    } catch {
      // Lock TTL clears it; don't fail the step on a rate-limited delete.
    }
  }
}

async function freshJob(env: AdminEnv, activeOnly: boolean): Promise<ProfileJob> {
  const query = activeOnly
    ? env.DB.prepare(
        "SELECT id, kcc_id, name FROM traders WHERE last_seen_at >= ? ORDER BY name COLLATE NOCASE",
      ).bind(Date.now() - STALE_PRIVATE_MS)
    : env.DB.prepare("SELECT id, kcc_id, name FROM traders ORDER BY name COLLATE NOCASE");
  const rows = await query.all<{ id: string; kcc_id: string | null; name: string }>();
  return {
    traders: rows.results.map((row) => ({
      id: row.id,
      profileId: row.kcc_id || row.id,
      name: row.name,
    })),
    index: 0,
    updated: 0,
    private: 0,
    missing: 0,
    failed: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    last: null,
    failures: [],
  };
}

async function refreshTrader(
  env: AdminEnv,
  trader: ProfileTrader,
): Promise<"updated" | "private" | "missing" | "incomplete"> {
  let owned: OwnedResponse;
  try {
    owned = await readOwned(env, trader.profileId, true, true);
    let passes = 1;
    while (!owned.complete && passes < PASSES_PER_STEP) {
      await touchLock(env);
      owned = await readOwned(env, trader.profileId, true, true);
      passes += 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("404")) return "missing";
    throw error;
  }
  if (!owned.complete) return "incomplete";
  const profile = owned.profile;
  if (!profile) return "missing";
  const stats = collectionStats(profile);
  await recordCollection(env, trader.id, stats);
  if (!stats) return "private";
  await addSsArtwork(env, owned.artwork);
  await syncCollectionLists(env, trader.id, owned);
  return "updated";
}

function collectionStats(profile: SyncedProfile): CollectionStats | null {
  if (!profile.publicCollection) return null;
  return {
    cards: profile.cards,
    sss: profile.sss,
    level: profile.level,
    collectionValue: profile.collectionValue,
  };
}

async function syncCollectionLists(env: AdminEnv, traderId: string, owned: OwnedResponse): Promise<void> {
  if (!owned.complete || owned.hidden || !owned.profile?.publicCollection) return;
  const duplicates =
    Object.keys(owned.duplicates ?? {}).length > 0
      ? (await readCatalog(env)).cards.map(cardKey).filter((key) => isSpare(owned.duplicates, key))
      : [];
  const previous = owned.previousDuplicates;
  const fresh = previous ? duplicates.filter((key) => !isSpare(previous, key)) : [];
  await syncLists(env, traderId, (key) => ownsCard(owned, key), duplicates, fresh);
}

function progressOf(job: ProfileJob, locked: boolean): ProfileSyncProgress {
  const done = job.finishedAt !== null || job.index >= job.traders.length;
  return {
    status: done ? "done" : "running",
    total: job.traders.length,
    index: job.index,
    updated: job.updated,
    private: job.private,
    missing: job.missing,
    failed: job.failed,
    current: done ? null : (job.traders[job.index]?.name ?? null),
    last: job.last,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    locked,
    failures: job.failures,
  };
}

async function lockHeld(env: AdminEnv): Promise<boolean> {
  const lock = await env.CARDS.get(LOCK_KEY);
  return Boolean(lock && Date.now() - Number(lock) < LOCK_MS);
}

async function touchLock(env: AdminEnv): Promise<void> {
  await writeKey(env, LOCK_KEY, String(Date.now()), { expirationTtl: 120 });
}
