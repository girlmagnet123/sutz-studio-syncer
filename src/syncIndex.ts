import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isScriptClassName,
  recordDigest,
  type ScriptClassName,
  type StudioInstanceRecord,
} from "./protocol.js";

export interface SyncIndexOptions {
  rootDir: string;
  // Defaults to the platform's usual behaviour (Windows and macOS fold case).
  caseInsensitive?: boolean;
  warn?: (message: string) => void;
}

export interface LocalScriptFile {
  className: ScriptClassName;
  path: string[];
}

export interface SyncEntry {
  readonly guid: string;
  readonly className: ScriptClassName;
  readonly path: readonly string[];
  readonly filePath: string;
  // Identity of the file on disk: the path, case-folded where the filesystem folds.
  readonly key: string;
  readonly digest: number;
  // Undefined until Studio has sent this script's source.
  source: string | undefined;
}

export interface SnapshotResult {
  scripts: number;
  pruned: number;
}

// What a file looked like the last time its content was confirmed.
interface Fingerprint {
  size: number;
  mtimeMs: number;
  // Set for fingerprints checked this session.
  source?: string;
  // Content hash; what a fingerprint loaded from disk is checked against.
  hash?: string;
}

interface RetryState {
  attempts: number;
  timer: NodeJS.Timeout | null;
}

const RETRY_DELAYS_MS = [100, 250, 500, 1000, 2000, 4000, 8000];
const SCRIPT_EXTENSION = ".luau";
// Dot files are never synced, pruned or watched, so the cache can live here.
const CACHE_FILE_NAME = ".sutz-cache.json";
const CACHE_VERSION = 1;
const CACHE_SAVE_DELAY_MS = 2000;
const RESERVED_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

// The sync folder is a function of Studio's scripts. This index is the single
// model of that state:
//
//   byGuid : guid -> entry            what Studio has
//   byKey  : file -> ordered guids    who wants each file; the first one owns it
//
// Every change updates the two maps and then calls materialize() for the one or
// two files involved. materialize() is idempotent: it makes that file match its
// owner, or deletes it when nobody owns it. Nothing else writes or deletes.
export class SyncIndex {
  private readonly rootDir: string;
  private readonly caseInsensitive: boolean;
  private readonly warn: (message: string) => void;
  private byGuid = new Map<string, SyncEntry>();
  private byKey = new Map<string, Set<string>>();
  // Last spelling used for each file, so an unowned file can still be deleted.
  private keyPaths = new Map<string, string>();
  // Files whose on-disk spelling is known to match the entry exactly.
  private readonly caseVerified = new Map<string, string>();
  private readonly warnedCollisions = new Set<string>();
  private readonly retries = new Map<string, RetryState>();
  // file -> fingerprint of content known to match. A file whose size and
  // modification time still match is confirmed with one stat instead of being
  // read back; reading thousands of files is the slow part of a reconnect.
  // Persisted between runs so a freshly started daemon benefits too.
  private readonly fingerprints = new Map<string, Fingerprint>();
  private cacheLoaded = false;
  private cacheDirty = false;
  private cacheTimer: NodeJS.Timeout | null = null;
  private hash = 0;
  private realRoot: string | null = null;

  public constructor(options: SyncIndexOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.caseInsensitive = options.caseInsensitive
      ?? (process.platform === "win32" || process.platform === "darwin");
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  public getRootDir(): string {
    return this.rootDir;
  }

  public ensureRoot(): void {
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  public get size(): number {
    return this.byGuid.size;
  }

  public get(guid: string): SyncEntry | undefined {
    return this.byGuid.get(guid);
  }

  // XOR of every entry's hash: order-independent and O(1) to keep up to date.
  public digest(): { count: number; hash: number } {
    return { count: this.byGuid.size, hash: this.hash };
  }

  public dispose(): void {
    this.cancelRetries();
    this.saveCache();
  }

  private cancelRetries(): void {
    for (const state of this.retries.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.retries.clear();
  }

  // The entry whose content belongs in this file, if any.
  public findByFile(filePath: string): SyncEntry | undefined {
    return this.ownerOf(this.keyOf(filePath));
  }

  // Add a script or update its path/source. Without a source, a known script
  // keeps the source it already has.
  public upsert(record: StudioInstanceRecord): SyncEntry | null {
    if (!isScriptClassName(record.className)) {
      this.remove(record.guid);
      return null;
    }

    const previous = this.byGuid.get(record.guid);
    const entry = this.createEntry(record, record.source ?? previous?.source);
    this.byGuid.set(entry.guid, entry);
    this.hash = (this.hash ^ (previous?.digest ?? 0) ^ entry.digest) >>> 0;

    if (previous && previous.key !== entry.key) {
      this.detach(previous);
      this.attach(entry);
      this.tryRename(previous, entry);
      this.materialize(previous.key);
    } else if (!previous) {
      this.attach(entry);
    }

    if (this.ownerOf(entry.key) === entry) {
      this.keyPaths.set(entry.key, entry.filePath);
    }
    this.materialize(entry.key);
    return entry;
  }

  // Path-only change for a script the index already knows.
  public move(guid: string, scriptPath: string[]): SyncEntry | null {
    const previous = this.byGuid.get(guid);
    if (!previous) {
      return null;
    }

    return this.upsert({
      guid,
      className: previous.className,
      name: scriptPath[scriptPath.length - 1],
      path: scriptPath,
    });
  }

  public remove(guid: string): boolean {
    const previous = this.byGuid.get(guid);
    if (!previous) {
      return false;
    }

    this.byGuid.delete(guid);
    this.hash = (this.hash ^ previous.digest) >>> 0;
    this.detach(previous);
    this.materialize(previous.key);
    return true;
  }

  // A local edit that Studio has accepted: the file already holds this source.
  public acceptLocalSource(entry: SyncEntry, source: string): void {
    entry.source = source;
    if (this.ownerOf(entry.key) === entry) {
      this.remember(entry.key, entry.filePath, source);
    }
  }

  // True when the file is known, from a stat alone, to still hold its owner's
  // source. Lets the daemon ignore watcher events caused by its own writes
  // (and by anything else that did not change the content) without a read.
  public isUnchanged(filePath: string): boolean {
    const key = this.keyOf(filePath);
    const owner = this.ownerOf(key);
    return owner?.source !== undefined && this.matchesFingerprint(key, owner.filePath, owner.source);
  }

  // Put a file back in line with its owner (or delete it if it has none).
  public restore(filePath: string): void {
    const key = this.keyOf(filePath);
    this.caseVerified.delete(key);
    this.materialize(key);
  }

  // Replace the whole model with a complete snapshot, then remove every script
  // file the snapshot does not account for. One pass over the records and one
  // pass over the folder.
  public replaceAll(records: Iterable<StudioInstanceRecord>): SnapshotResult {
    this.cancelRetries();
    this.ensureRoot();
    this.loadCache();
    this.byGuid = new Map();
    this.byKey = new Map();
    this.keyPaths = new Map();
    this.caseVerified.clear();
    this.warnedCollisions.clear();
    this.hash = 0;

    for (const record of records) {
      if (!isScriptClassName(record.className) || this.byGuid.has(record.guid)) {
        continue;
      }
      const entry = this.createEntry(record, record.source);
      this.byGuid.set(entry.guid, entry);
      this.hash = (this.hash ^ entry.digest) >>> 0;
      this.attach(entry);
    }
    for (const [key, guids] of this.byKey) {
      const owner = this.byGuid.get(guids.values().next().value as string);
      if (owner) this.keyPaths.set(key, owner.filePath);
    }

    const pruned = this.prune();
    for (const key of this.fingerprints.keys()) {
      if (!this.byKey.has(key)) {
        this.fingerprints.delete(key);
        this.cacheDirty = true;
      }
    }

    for (const key of this.byKey.keys()) {
      if (this.ownerOf(key)?.source !== undefined) {
        this.materialize(key);
      }
    }

    return { scripts: this.byGuid.size, pruned };
  }

  public getFilePath(record: Pick<StudioInstanceRecord, "className" | "path">): string {
    const parents = record.path.slice(0, -1).map((segment) => this.sanitizeSegment(segment));
    const baseName = this.sanitizeSegment(record.path[record.path.length - 1] ?? "");
    const suffix = record.className === "Script"
      ? ".server.luau"
      : record.className === "LocalScript" ? ".client.luau" : SCRIPT_EXTENSION;

    return path.join(this.rootDir, ...parents, baseName + suffix);
  }

  // True for files this index could own: .luau files under the root that are
  // not inside (or named as) a dot entry. Everything else is left alone.
  public isManagedFile(filePath: string): boolean {
    const relative = path.relative(this.rootDir, path.resolve(filePath));
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
      return false;
    }

    const segments = relative.split(path.sep);
    return segments.every((segment) => !segment.startsWith("."))
      && segments[segments.length - 1].toLowerCase().endsWith(SCRIPT_EXTENSION);
  }

  // Map a file someone created locally to the Studio script it describes.
  public parseScriptFilePath(filePath: string): LocalScriptFile | null {
    if (!this.isManagedFile(filePath)) {
      return null;
    }

    const segments = path.relative(this.rootDir, path.resolve(filePath)).split(path.sep);
    const fileName = segments.pop() as string;
    const lowerName = fileName.toLowerCase();
    let className: ScriptClassName = "ModuleScript";
    let suffixLength = SCRIPT_EXTENSION.length;

    if (lowerName.endsWith(".server.luau")) {
      className = "Script";
      suffixLength = ".server.luau".length;
    } else if (lowerName.endsWith(".client.luau")) {
      className = "LocalScript";
      suffixLength = ".client.luau".length;
    }

    const instanceName = fileName.slice(0, -suffixLength);
    if (instanceName.trim() === "" || segments.length === 0
      || segments.some((segment) => segment.trim() === "")) {
      return null;
    }

    return { className, path: [...segments, instanceName] };
  }

  private createEntry(record: StudioInstanceRecord, source: string | undefined): SyncEntry {
    const className = record.className as ScriptClassName;
    const scriptPath = [...record.path];
    const filePath = this.getFilePath({ className, path: scriptPath });

    return {
      guid: record.guid,
      className,
      path: scriptPath,
      filePath,
      key: this.foldCase(filePath),
      digest: recordDigest(record.guid, className, scriptPath),
      source,
    };
  }

  private keyOf(filePath: string): string {
    return this.foldCase(path.normalize(path.resolve(filePath)));
  }

  private foldCase(normalizedPath: string): string {
    return this.caseInsensitive ? normalizedPath.toLowerCase() : normalizedPath;
  }

  private ownerOf(key: string): SyncEntry | undefined {
    const guids = this.byKey.get(key);
    if (!guids) {
      return undefined;
    }

    return this.byGuid.get(guids.values().next().value as string);
  }

  private attach(entry: SyncEntry): void {
    let guids = this.byKey.get(entry.key);
    if (!guids) {
      guids = new Set();
      this.byKey.set(entry.key, guids);
    }
    guids.add(entry.guid);

    if (guids.size > 1 && !this.warnedCollisions.has(entry.key)) {
      this.warnedCollisions.add(entry.key);
      this.warn(
        `${guids.size} Studio scripts map to ${this.display(entry.filePath)}; `
          + "the file follows the first one until the others are renamed.",
      );
    }
  }

  private detach(entry: SyncEntry): void {
    const guids = this.byKey.get(entry.key);
    if (!guids) {
      return;
    }

    guids.delete(entry.guid);
    if (guids.size === 0) {
      this.byKey.delete(entry.key);
    }
    if (guids.size <= 1) {
      this.warnedCollisions.delete(entry.key);
    }

    const owner = this.ownerOf(entry.key);
    if (owner) {
      this.keyPaths.set(entry.key, owner.filePath);
    }
  }

  // A script that moved, and is the only claimant of both its old and new
  // file, is renamed on disk. That is O(1) and keeps the content even before
  // Studio has sent the source. materialize() covers every other case.
  private tryRename(previous: SyncEntry, entry: SyncEntry): void {
    if (this.byKey.has(previous.key) || this.byKey.get(entry.key)?.size !== 1) {
      return;
    }

    const from = this.keyPaths.get(previous.key) ?? previous.filePath;
    if (!fs.existsSync(from)) {
      return;
    }

    try {
      try {
        fs.renameSync(from, entry.filePath);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
        fs.mkdirSync(path.dirname(entry.filePath), { recursive: true });
        fs.renameSync(from, entry.filePath);
      }
    } catch {
      return;
    }

    this.keyPaths.delete(previous.key);
    this.caseVerified.delete(previous.key);
    this.forgetFingerprint(previous.key);
    this.removeEmptyParents(path.dirname(from));
  }

  private materialize(key: string): void {
    try {
      this.materializeOnce(key);
    } catch (error) {
      this.scheduleRetry(key, error);
      return;
    }

    const state = this.retries.get(key);
    if (state) {
      if (state.timer) clearTimeout(state.timer);
      this.retries.delete(key);
    }
  }

  private materializeOnce(key: string): void {
    const owner = this.ownerOf(key);

    if (!owner) {
      const filePath = this.keyPaths.get(key);
      if (filePath === undefined) {
        return;
      }

      try {
        fs.unlinkSync(filePath);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
      this.keyPaths.delete(key);
      this.caseVerified.delete(key);
      this.forgetFingerprint(key);
      this.removeEmptyParents(path.dirname(filePath));
      return;
    }

    if (owner.source !== undefined && !this.matchesFingerprint(key, owner.filePath, owner.source)) {
      let current: string | undefined;
      try {
        current = fs.readFileSync(owner.filePath, "utf8");
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }

      // Identical content is left untouched: no write, no mtime change, no
      // watcher event, nothing for editors or language servers to re-read.
      if (current !== owner.source) {
        this.writeFile(owner.filePath, owner.source);
      }
      this.remember(key, owner.filePath, owner.source);
    }

    this.ensureCase(key, owner.filePath);
  }

  private matchesFingerprint(key: string, filePath: string, source: string): boolean {
    const known = this.fingerprints.get(key);
    if (!known) {
      return false;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return false;
    }
    if (!stat.isFile() || stat.size !== known.size || stat.mtimeMs !== known.mtimeMs) {
      return false;
    }

    if (known.source === undefined) {
      // Loaded from the cache file: compare by content hash, once.
      if (known.hash !== hashSource(source)) {
        return false;
      }
      known.source = source;
      return true;
    }
    return known.source === source;
  }

  private remember(key: string, filePath: string, source: string): void {
    try {
      const stat = fs.statSync(filePath);
      this.fingerprints.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, source });
    } catch {
      this.fingerprints.delete(key);
    }
    this.markCacheDirty();
  }

  private forgetFingerprint(key: string): void {
    if (this.fingerprints.delete(key)) {
      this.markCacheDirty();
    }
  }

  private markCacheDirty(): void {
    this.cacheDirty = true;
    if (this.cacheTimer) {
      return;
    }
    this.cacheTimer = setTimeout(() => {
      this.cacheTimer = null;
      this.saveCache();
    }, CACHE_SAVE_DELAY_MS);
    this.cacheTimer.unref();
  }

  // The cache only ever saves a read: a missing, stale or corrupt cache file
  // just means files are read back and compared as usual.
  private loadCache(): void {
    if (this.cacheLoaded) {
      return;
    }
    this.cacheLoaded = true;

    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.rootDir, CACHE_FILE_NAME), "utf8"));
      if (parsed?.version !== CACHE_VERSION || typeof parsed.files !== "object" || parsed.files === null) {
        return;
      }
      for (const [relativePath, value] of Object.entries(parsed.files)) {
        if (!Array.isArray(value) || typeof value[0] !== "number" || typeof value[1] !== "number"
          || typeof value[2] !== "string") {
          continue;
        }
        const key = this.keyOf(path.join(this.rootDir, relativePath));
        if (!this.fingerprints.has(key)) {
          this.fingerprints.set(key, { size: value[0], mtimeMs: value[1], hash: value[2] });
        }
      }
    } catch {
      // No cache yet, or not readable: nothing to do.
    }
  }

  private saveCache(): void {
    if (this.cacheTimer) {
      clearTimeout(this.cacheTimer);
      this.cacheTimer = null;
    }
    if (!this.cacheDirty) {
      return;
    }
    this.cacheDirty = false;

    const files: Record<string, [number, number, string]> = {};
    for (const [key, fingerprint] of this.fingerprints) {
      const filePath = this.keyPaths.get(key);
      const hash = fingerprint.hash ?? (fingerprint.source === undefined ? undefined : hashSource(fingerprint.source));
      if (filePath === undefined || hash === undefined) {
        continue;
      }
      fingerprint.hash = hash;
      files[path.relative(this.rootDir, filePath)] = [fingerprint.size, fingerprint.mtimeMs, hash];
    }

    try {
      fs.writeFileSync(
        path.join(this.rootDir, CACHE_FILE_NAME),
        JSON.stringify({ version: CACHE_VERSION, files }),
        "utf8",
      );
    } catch {
      // The sync folder may be gone or read-only; the cache is optional.
    }
  }

  private writeFile(filePath: string, source: string): void {
    try {
      fs.writeFileSync(filePath, source, "utf8");
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, source, "utf8");
    }
  }

  // On a case-folding filesystem `foo.luau` and `Foo.luau` are the same file,
  // so a case-only rename in Studio must rename the file (or folder) in place.
  private ensureCase(key: string, filePath: string): void {
    if (!this.caseInsensitive || this.caseVerified.get(key) === filePath) {
      return;
    }

    let realRoot: string;
    let actual: string;
    try {
      realRoot = this.realRoot ??= fs.realpathSync.native(this.rootDir);
      actual = fs.realpathSync.native(filePath);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return;
      throw error;
    }

    const wanted = path.relative(this.rootDir, filePath).split(path.sep);
    const found = path.relative(realRoot, actual).split(path.sep);
    if (wanted.length !== found.length) {
      return;
    }

    let directory = this.rootDir;
    for (let index = 0; index < wanted.length; index++) {
      if (found[index] !== wanted[index]) {
        if (found[index].toLowerCase() !== wanted[index].toLowerCase()) {
          return; // Not a case difference (a link, for example); leave it.
        }
        fs.renameSync(path.join(directory, found[index]), path.join(directory, wanted[index]));
      }
      directory = path.join(directory, wanted[index]);
    }

    this.caseVerified.set(key, filePath);
  }

  // Delete every script file no entry claims, and every folder that leaves
  // empty. Files that are not scripts, and dot entries, are never touched.
  private prune(): number {
    let pruned = 0;

    const walk = (directory: string): number => {
      let remaining = 0;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch {
        return 1;
      }

      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);

        if (entry.name.startsWith(".")) {
          remaining += 1;
        } else if (entry.isDirectory()) {
          if (walk(fullPath) > 0) {
            remaining += 1;
          } else {
            try {
              fs.rmdirSync(fullPath);
            } catch {
              remaining += 1;
            }
          }
        } else if (!entry.name.toLowerCase().endsWith(SCRIPT_EXTENSION)) {
          remaining += 1;
        } else if (this.byKey.has(this.foldCase(fullPath))) {
          remaining += 1;
          const key = this.foldCase(fullPath);
          // The walk sees real on-disk names, so an exact match settles the
          // spelling without a lookup per file later.
          if (this.ownerOf(key)?.filePath === fullPath) {
            this.caseVerified.set(key, fullPath);
          }
        } else {
          const key = this.foldCase(fullPath);
          try {
            fs.unlinkSync(fullPath);
            pruned += 1;
          } catch (error) {
            remaining += 1;
            this.keyPaths.set(key, fullPath);
            this.scheduleRetry(key, error);
          }
        }
      }

      return remaining;
    };

    walk(this.rootDir);
    return pruned;
  }

  private removeEmptyParents(startDirectory: string): void {
    let current = path.resolve(startDirectory);

    for (;;) {
      const relative = path.relative(this.rootDir, current);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
        return;
      }

      try {
        fs.rmdirSync(current); // Only ever removes an empty folder.
      } catch (error) {
        if (!hasCode(error, "ENOENT")) return;
      }
      current = path.dirname(current);
    }
  }

  // A locked or blocked file must not take the daemon down or be forgotten.
  private scheduleRetry(key: string, error: unknown): void {
    let state = this.retries.get(key);
    if (!state) {
      state = { attempts: 0, timer: null };
      this.retries.set(key, state);
    }
    if (state.timer) {
      return;
    }

    const filePath = this.ownerOf(key)?.filePath ?? this.keyPaths.get(key) ?? key;
    const reason = error instanceof Error ? error.message : String(error);
    if (state.attempts >= RETRY_DELAYS_MS.length) {
      this.retries.delete(key);
      this.warn(`Gave up updating ${this.display(filePath)}: ${reason}. The next snapshot will try again.`);
      return;
    }
    if (state.attempts === 0) {
      this.warn(`Could not update ${this.display(filePath)}: ${reason}. Retrying.`);
    }

    const pending = state;
    pending.timer = setTimeout(() => {
      pending.timer = null;
      this.materialize(key);
    }, RETRY_DELAYS_MS[pending.attempts]);
    pending.timer.unref();
    pending.attempts += 1;
  }

  // Studio names can hold anything; file names cannot. Nothing produced here
  // is `.`/`..`, starts with a dot, ends with a dot or space, or is a Windows
  // device name, so a script can never land outside the root or in a dot folder.
  private sanitizeSegment(segment: string): string {
    let value = segment.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
    value = value.replace(/[. ]+$/, (match) => "_".repeat(match.length));
    if (value.startsWith(".")) {
      value = `_${value.slice(1)}`;
    }
    if (value === "") {
      return "unnamed";
    }
    if (RESERVED_DEVICE_NAME.test(value)) {
      value = `_${value}`;
    }

    return value;
  }

  private display(filePath: string): string {
    return path.relative(process.cwd(), filePath) || filePath;
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function hashSource(source: string): string {
  return createHash("sha1").update(source, "utf8").digest("base64");
}
