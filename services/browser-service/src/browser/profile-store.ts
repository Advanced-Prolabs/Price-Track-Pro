import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { decryptJson, deriveKey, encryptJson, type EncryptedEnvelope } from "./secret-box.js";

/**
 * Persistent browser profile store.
 *
 * A browser profile is a Chromium user-data directory. It is what makes
 * cookies, localStorage, sessionStorage, IndexedDB and the HTTP cache survive a
 * browser restart, so a retailer session established once keeps working.
 *
 * Layout under the configured storage root:
 *   <root>/browser-profiles/<profileId>/   Chromium user-data directory
 *   <root>/session-states/<profileId>.enc.json  encrypted storage-state snapshot
 *
 * A profile directory is a credential store: it holds the retailer session
 * cookies. Three controls therefore apply:
 *   1. directories are created `0700` and every profile id is validated, so an
 *      id can never escape the storage root;
 *   2. the portable snapshot of the session (`context.storageState()`) is
 *      written as an AES-256-GCM ciphertext (`0600`), because Chromium's own
 *      on-disk cookie encryption on Linux is derived from a fixed key;
 *   3. nothing here ever returns or logs cookie values — only counts.
 */

const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{2,80}$/;
const SNAPSHOT_SUFFIX = ".enc.json";
const PROFILES_DIR = "browser-profiles";
const STATES_DIR = "session-states";

export interface ProfileInspection {
  profileId: string;
  exists: boolean;
  hasSnapshot: boolean;
  snapshotBytes: number;
  updatedAt: Date | null;
}

export interface StorageStateLike {
  cookies: Array<Record<string, unknown>>;
  origins: Array<Record<string, unknown>>;
}

export interface SessionMaterialSummary {
  /** Number of cookies in the stored session — never their values. */
  cookieCount: number;
  /** Origins that hold localStorage data. */
  originCount: number;
}

export function isValidProfileId(profileId: string): boolean {
  return PROFILE_ID.test(profileId);
}

export function summarizeStorageState(state: StorageStateLike | null): SessionMaterialSummary {
  if (!state) return { cookieCount: 0, originCount: 0 };
  const origins = state.origins.filter((origin) => {
    const items = (origin as { localStorage?: unknown[] }).localStorage;
    return Array.isArray(items) && items.length > 0;
  });
  return { cookieCount: state.cookies.length, originCount: origins.length };
}

export class ProfileStore {
  private readonly root: string;
  private readonly key: Buffer;

  constructor(options: { root: string; secret: string }) {
    this.root = path.resolve(options.root);
    this.key = deriveKey(options.secret);
  }

  get rootDir(): string {
    return this.root;
  }

  private profileDirFor(profileId: string): string {
    if (!isValidProfileId(profileId)) {
      throw new Error(`invalid profile id: ${JSON.stringify(profileId).slice(0, 80)}`);
    }
    return path.join(this.root, PROFILES_DIR, profileId);
  }

  /** The Chromium user-data directory for a profile (created on demand). */
  profileDir(profileId: string): string {
    return this.profileDirFor(profileId);
  }

  private snapshotPathFor(profileId: string): string {
    if (!isValidProfileId(profileId)) {
      throw new Error(`invalid profile id: ${JSON.stringify(profileId).slice(0, 80)}`);
    }
    return path.join(this.root, STATES_DIR, `${profileId}${SNAPSHOT_SUFFIX}`);
  }

  /** True when a Chromium profile directory already exists (i.e. a restart). */
  async exists(profileId: string): Promise<boolean> {
    try {
      const info = await stat(this.profileDirFor(profileId));
      return info.isDirectory();
    } catch {
      return false;
    }
  }

  /** Creates the Chromium user-data directory with owner-only permissions. */
  async ensure(profileId: string): Promise<string> {
    const dir = this.profileDirFor(profileId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch(() => {});
    return dir;
  }

  /**
   * Writes the encrypted session snapshot. Written to a temporary file and
   * renamed, so a crash mid-write cannot leave a half-written snapshot behind.
   */
  async saveState(profileId: string, state: StorageStateLike): Promise<void> {
    const target = this.snapshotPathFor(profileId);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await chmod(path.dirname(target), 0o700).catch(() => {});
    const envelope: EncryptedEnvelope = encryptJson(state, this.key);
    const temp = `${target}.tmp`;
    await writeFile(temp, JSON.stringify(envelope), { encoding: "utf8", mode: 0o600 });
    await chmod(temp, 0o600).catch(() => {});
    await rename(temp, target);
  }

  /**
   * Reads the encrypted snapshot. Any failure (missing file, wrong key,
   * tampering) yields null so the caller starts a fresh session instead of
   * trusting damaged state.
   */
  async loadState(profileId: string): Promise<StorageStateLike | null> {
    try {
      const raw = await readFile(this.snapshotPathFor(profileId), "utf8");
      const parsed = JSON.parse(raw) as unknown;
      const state = decryptJson<StorageStateLike>(parsed, this.key);
      if (!state || !Array.isArray(state.cookies) || !Array.isArray(state.origins)) return null;
      return state;
    } catch {
      return null;
    }
  }

  /** Removes a profile: the Chromium directory and its encrypted snapshot. */
  async remove(profileId: string): Promise<void> {
    await rm(this.profileDirFor(profileId), { recursive: true, force: true });
    await rm(this.snapshotPathFor(profileId), { force: true });
  }

  private async listIn(dir: string): Promise<string[]> {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      return entries.map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  /** Every profile id that has a Chromium directory or a stored snapshot. */
  async list(): Promise<string[]> {
    const ids = new Set<string>();
    for (const name of await this.listIn(path.join(this.root, PROFILES_DIR))) {
      if (isValidProfileId(name)) ids.add(name);
    }
    for (const name of await this.listIn(path.join(this.root, STATES_DIR))) {
      if (!name.endsWith(SNAPSHOT_SUFFIX)) continue;
      const id = name.slice(0, -SNAPSHOT_SUFFIX.length);
      if (isValidProfileId(id)) ids.add(id);
    }
    return [...ids];
  }

  async inspect(profileId: string): Promise<ProfileInspection> {
    const inspection: ProfileInspection = { profileId, exists: false, hasSnapshot: false, snapshotBytes: 0, updatedAt: null };
    try {
      const info = await stat(this.profileDirFor(profileId));
      inspection.exists = info.isDirectory();
    } catch {
      return inspection;
    }
    try {
      const snapshot = await stat(this.snapshotPathFor(profileId));
      inspection.hasSnapshot = true;
      inspection.snapshotBytes = snapshot.size;
      inspection.updatedAt = snapshot.mtime;
    } catch {
      /* no snapshot yet: the directory is still a usable profile */
    }
    return inspection;
  }

  /**
   * Retention: deletes every profile that is not in `keep` and is older than
   * `olderThanMs`. Returns the ids removed.
   */
  async prune(keep: Iterable<string>, options: { olderThanMs?: number } = {}): Promise<string[]> {
    const keepSet = new Set(keep);
    const olderThanMs = options.olderThanMs ?? 0;
    const removed: string[] = [];
    for (const profileId of await this.list()) {
      if (keepSet.has(profileId)) continue;
      if (olderThanMs > 0) {
        let reference: Date | null = null;
        try {
          reference = (await stat(this.profileDirFor(profileId))).mtime;
        } catch {
          try {
            reference = (await stat(this.snapshotPathFor(profileId))).mtime;
          } catch {
            reference = null;
          }
        }
        if (reference && Date.now() - reference.getTime() < olderThanMs) continue;
      }
      await this.remove(profileId);
      removed.push(profileId);
    }
    return removed;
  }
}
