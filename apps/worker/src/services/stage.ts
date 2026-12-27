// Staging and committing one version (docs/spec.md, reuse by hash and commit-last). The inline
// publish, update and restore paths and the bundle upload path all write a version through these:
// objects go to R2 first under a unique per-attempt prefix `artifacts/<id>/v<n>.<nonce>/`, then
// one guarded D1 batch inserts the version row (and, for a publish, the artifact row), advances
// current_version and consumes the upload ticket, or does none of it. Each attempt records its
// prefix in staging_attempts before its first put (services/attempts.ts), and the batch needs that
// row and deletes it, so a killed invocation can only leave unreferenced objects under its own
// attempt prefix, which the hourly scheduled sweep removes.
import {
  type ArtifactEditing,
  type ArtifactType,
  type ArtifactTypeDef,
  ASSET_PATH_RE,
  type EffectiveRole,
  LIMITS,
  type PublishResult,
  type PublishWarning,
  sourceFileOf,
  sourcePathForText,
  TTL,
  type Visibility,
} from "@plinth/shared";
import { appUrl, contentOrigin } from "../config.ts";
import { contentSources } from "../content/csp.ts";
import type { ArtifactRow, VersionRow } from "../db/schema.ts";
import { hashToken, newArtifactId, newId, randomString } from "../lib/crypto.ts";
import { ApiError, isUniqueViolation, notFound, unauthorized } from "../lib/errors.ts";
import { enforce } from "../lib/ratelimit.ts";
import { nowIso } from "../lib/time.ts";
import { mayCreateArtifacts } from "../policy.ts";
import { notifyRoom, notifyViewers } from "../rooms/notify.ts";
import { getVersionRow, requireArtifact, versionCapabilities } from "./artifacts.ts";
import {
  checkAsset,
  requireTypeDef,
  resolveSource,
  typeHooks,
  typePublishWarnings,
  typeSourceWarnings,
} from "./artifactTypes.ts";
import {
  ATTEMPT_GUARD,
  attemptCutoff,
  claimAttempt,
  forgetAttempt,
  recordAttempt,
} from "./attempts.ts";
import {
  CATEGORY_SET,
  keyOf,
  leavesShare,
  prunePersonalCategories,
  resolveCategory,
} from "./categories.ts";
import type { Ctx } from "./context.ts";
import { copyFolderClash, copyFolderError } from "./copies.ts";
import { scanPublish } from "./publishCheck.ts";
import {
  artifactRoot,
  assetContentType,
  attemptPrefix,
  type CopiedFromEntry,
  deletePrefix,
  type FileEntry,
  type ManifestEntry,
  parseManifest,
  relativePrefix,
  sha256Hex,
  sourceTooLarge,
  tooManyAssets,
  validStoredAt,
  versionTooLarge,
} from "./storage.ts";
import { scheduleThumbnail } from "./thumbnails.ts";
import { artifactLimitFor, getUserById, storageLimitOf } from "./users.ts";

/** What a staged version will become. */
export type VersionTarget =
  /** A new artifact: `artifactId` is fresh and has no row yet (commitStaged inserts it). */
  | {
      mode: "publish";
      artifactId: string;
      type: ArtifactType;
      title?: string;
      category?: string;
      /** v1's note: only the app's New and Import set one (REST, never MCP). */
      note?: string;
      /** Where it is edited ("code": its source lives in code; docs/spec.md "Published from code"). */
      editing?: ArtifactEditing;
    }
  | {
      mode: "update";
      artifact: ArtifactRow;
      baseVersion?: number;
      note?: string;
      /** The resolved category to set with this version (owner only, checked by the caller). */
      category?: string;
      /** Where it is edited from now on, set with this version; undefined keeps it. */
      editing?: ArtifactEditing;
      /**
       * The caller's role on the artifact (from the edit check): an editor's result carries
       * nothing about the owner's category sharing.
       */
      role?: EffectiveRole | null;
    };

/** A version's files after staging: every object it needs is in R2, nothing is committed. */
export interface StagedVersion {
  /** `artifacts/<id>/v<n>.<nonce>/` */
  prefix: string;
  entries: ManifestEntry[];
  /** What a viewer loads: every file, reused ones included. */
  logicalBytes: number;
  /** Bytes put to R2 by this attempt. */
  writtenBytes: number;
  written: number;
  reused: number;
}

export interface Stager {
  /** `artifacts/<id>/v<n>.<nonce>/` */
  readonly prefix: string;
  /**
   * Wait until a file of `size` bytes fits the in-flight budget (or nothing is in flight), so the
   * caller allocates it only then. With it, the file bytes alive at once stay within
   * max(LIMITS.bundleInFlightBytes, the largest file), not one file more.
   */
  reserve(size: number): Promise<void>;
  /** Validate, hash, then reuse or put one file; awaits back-pressure from the in-flight budget. */
  add(path: string, bytes: Uint8Array): Promise<void>;
  /** An inline `{path, sha256}`: reuse that file from the current version. */
  addRef(path: string, sha256: string): void;
  /**
   * A file copied from another artifact (copy_files, services/copies.ts), at its final path: a
   * prefix strip never moves it, and it is never reported as sent by this request.
   */
  addCopy(
    path: string,
    bytes: Uint8Array,
    contentType: string,
    from: CopiedFromEntry,
  ): Promise<void>;
  /**
   * Settle every put, apply the prefix strip, write the source under its own prefix, and check
   * the count, size, references and paths.
   */
  finish(opts?: { stripPrefix?: string }): Promise<StagedVersion>;
  /**
   * Abandon the attempt: settle every put, claim its staging_attempts row, delete this attempt's
   * prefix, then the row (a failed delete leaves the claimed row for the scheduled sweep). Once the commit has
   * begun (commitStaged) it does nothing: the commit owns the objects from then on, deleting them
   * itself if its batch fails. So an abort and a commit never both proceed.
   */
  abort(): Promise<void>;
}

// ---------- actors and targets ----------

function requireActor(ctx: Ctx): { userId: string; connectionId: string | null } {
  const p = ctx.principal;
  if (p.kind === "user") return { userId: p.userId, connectionId: null };
  if (p.kind === "agent") return { userId: p.userId, connectionId: p.connectionId };
  throw unauthorized();
}

function artifactLimitError(limit: number): ApiError {
  return new ApiError(
    "quota_exceeded",
    `Artifact limit reached (${limit}). Delete one or ask for a higher limit.`,
    { limit, next: "Delete an artifact you no longer need, or update an existing one" },
  );
}

/**
 * The artifact ids live publish-mode upload tickets hold for `ownerId`, and when the first of them
 * expires. Live means a ticket that could still commit: open, unexpired, attempts left, and its
 * credential still valid (the connection unrevoked, or the ADMIN_TOKEN it was minted with still
 * the single-user token), as the commit's TICKET_GUARD and ticketCtx require.
 */
async function liveReservations(
  ctx: Ctx,
  ownerId: string,
): Promise<{ n: number; until: string | null }> {
  const c = ctx.config;
  const adminHash = c.singleUserMode && c.adminToken ? await hashToken(c.adminToken) : null;
  const r = await ctx.env.DB.prepare(
    `SELECT count(*) AS n, min(expires_at) AS until FROM upload_tickets t
      WHERE t.user_id = ?1 AND t.mode = 'publish' AND t.state = 'open' AND t.expires_at > ?2
        AND t.attempts < ?3
        AND ((t.credential = 'connection' AND EXISTS (SELECT 1 FROM agent_connections c
               WHERE c.id = t.connection_id AND c.user_id = t.user_id AND c.revoked_at IS NULL))
          OR (t.credential = 'admin' AND t.admin_token_hash = ?4))`,
  )
    .bind(ownerId, nowIso(), LIMITS.maxTicketAttempts, adminHash)
    .first<{ n: number; until: string | null }>();
  return { n: r?.n ?? 0, until: r?.until ?? null };
}

function reservedLimitError(
  limit: number,
  artifacts: number,
  held: { n: number; until: string | null },
): ApiError {
  const uploads = held.n === 1 ? "1 upload" : `${held.n} uploads`;
  return new ApiError(
    "quota_exceeded",
    `Artifact limit reached (${limit}): ${artifacts} artifacts so far, and ${uploads} in progress that will add ${held.n === 1 ? "one" : "theirs"}.`,
    {
      limit,
      artifacts,
      reserved_uploads: held.n,
      reserved_until: held.until,
      next:
        "Send the bundle of an upload you started (start_upload), or wait until it expires" +
        (held.until ? ` (by ${held.until})` : "") +
        "; or delete an artifact you no longer need, or update an existing one",
    },
  );
}

async function liveArtifactCount(ctx: Ctx, ownerId: string): Promise<number> {
  const r = await ctx.env.DB.prepare(
    "SELECT count(*) AS n FROM artifacts WHERE owner_id = ?1 AND deleted_at IS NULL",
  )
    .bind(ownerId)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

/**
 * The publish scope check and the artifact-count pre-check, then a target with a fresh id, or with
 * `artifactId` when one was reserved earlier (a publish-mode upload ticket names its id at mint).
 * A new reservation or inline publish also counts the ids live publish-mode upload tickets hold, so
 * reservations cannot pile up past the limit. Redeeming a ticket (`artifactId` given) counts
 * artifacts only, like the commit batch's guard: its slot was checked at mint, and counting the
 * other tickets there would let two tickets that raced past the mint check refuse each other.
 */
export async function newArtifactTarget(
  ctx: Ctx,
  input: {
    type: ArtifactType;
    title?: string;
    category?: string;
    artifactId?: string;
    editing?: ArtifactEditing;
  },
): Promise<VersionTarget> {
  const actor = requireActor(ctx);
  // A token limited to one artifact never creates one (policy.mayCreateArtifacts): publish_artifact,
  // POST /artifacts, start_upload and POST /uploads without id, and a publish ticket's redeem. The
  // message does not echo the artifact's id.
  if (!mayCreateArtifacts(ctx.principal)) {
    throw new ApiError(
      "forbidden",
      "This token is limited to one artifact and cannot create artifacts",
      {
        reason: "token_bound",
        next: "Publish a new version of that artifact (pass its id), or use a token without that limit",
      },
    );
  }
  if (ctx.principal.kind === "agent" && !ctx.principal.scopes.has("artifacts:write")) {
    throw new ApiError("forbidden", "This token lacks the artifacts:write scope");
  }
  const user = await getUserById(ctx.db, actor.userId);
  if (!user) throw unauthorized();
  requireTypeDef(input.type);
  const limit = artifactLimitFor(ctx.config, user);
  const artifacts = await liveArtifactCount(ctx, user.id);
  if (artifacts >= limit) throw artifactLimitError(limit);
  if (input.artifactId === undefined) {
    const held = await liveReservations(ctx, user.id);
    if (artifacts + held.n >= limit) throw reservedLimitError(limit, artifacts, held);
  }
  const title = input.title?.trim();
  // Resolved here for an inline publish, a ticket mint and a ticket redeem alike: a redeem snaps
  // again, so a respelling the owner made in the meantime (same key) wins. A rename or merge to a
  // name with another key reaches open tickets through renameCategory, which moves their name too.
  const category =
    input.category !== undefined ? await resolveCategory(ctx, user.id, input.category) : undefined;
  return {
    mode: "publish",
    artifactId: input.artifactId ?? newArtifactId(),
    type: input.type,
    ...(title ? { title } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(input.editing !== undefined ? { editing: input.editing } : {}),
  };
}

export function conflictError(stated: number, current: number): ApiError {
  return new ApiError("conflict", `Version ${stated} is not current; current is ${current}`, {
    current_version: current,
    next: `v${current} is current; check what changed (get_artifact), then send your change again with base_version ${current}`,
  });
}

/** requireArtifact(edit) plus an early base check (a stale base is a conflict, before any rate hit). */
export async function updateTarget(
  ctx: Ctx,
  ref: string,
  input: { baseVersion?: number; note?: string },
): Promise<VersionTarget> {
  const { artifact, role } = await requireArtifact(ctx, ref, "edit");
  requireTypeDef(artifact.type);
  if (input.baseVersion !== undefined && input.baseVersion !== artifact.currentVersion) {
    throw conflictError(input.baseVersion, artifact.currentVersion);
  }
  const note = input.note?.trim();
  return {
    mode: "update",
    artifact,
    role,
    ...(input.baseVersion !== undefined ? { baseVersion: input.baseVersion } : {}),
    ...(note ? { note } : {}),
  };
}

/** The per-user publish rate (MAX_PUBLISHES_PER_HOUR). */
export async function enforcePublishRate(ctx: Ctx): Promise<void> {
  const { userId } = requireActor(ctx);
  await enforce(
    ctx.env.DB,
    `publish:${userId}`,
    ctx.config.maxPublishesPerHour,
    3600,
    `Publish limit reached (${ctx.config.maxPublishesPerHour} per hour)`,
  );
}

// ---------- the stager ----------

interface Entry extends ManifestEntry {
  /** The path the file arrived under (before a prefix strip). */
  rawPath: string;
  /** Written by this attempt under prefix + rawPath (or pending: a source candidate). */
  own: boolean;
  /** Bytes kept until finish: source candidates only. */
  pending?: Uint8Array;
  /** A copy from another artifact (addCopy): at its final path, never moved by a prefix strip. */
  fixed?: boolean;
}

interface Reusable {
  stored_at: string;
  size_bytes: number;
  content_type: string;
  /** A copied file's record (copy_files), kept when it is reused as {path, sha256}. */
  copied_from?: CopiedFromEntry;
}

/** What finish learned that commitStaged needs, kept beside the pinned StagedVersion shape. */
interface StagedExtra {
  stager: VersionStager;
  capabilities: string | null;
  title: string;
  warnings: PublishWarning[];
}

const stagedExtras = new WeakMap<StagedVersion, StagedExtra>();

/** At most this many R2 puts run at once (Workers allow six open connections per request). */
const MAX_PARALLEL_PUTS = 6;
const MAX_PATH_ERRORS = 20;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

const SCAN_TYPES = /^(text\/html|text\/css|text\/javascript|application\/javascript)/;

function pathProblem(path: string): string | null {
  if (path.length > LIMITS.maxAssetPathLength)
    return `longer than ${LIMITS.maxAssetPathLength} characters`;
  if (path.startsWith("__plinth/")) return "__plinth/ is reserved for Plinth";
  if (!ASSET_PATH_RE.test(path)) {
    if (/[^A-Za-z0-9._\-/]/.test(path))
      return "only letters, digits, '.', '_', '-' and '/' are allowed; rename the file";
    return "not a plain relative path (no leading '/', empty segment, '.' or '..', or trailing '/')";
  }
  return null;
}

function pathError(paths: { path: string; reason: string }[]): ApiError {
  return new ApiError(
    "invalid_input",
    `${paths.length === 1 ? "1 path" : `${paths.length} paths`} cannot be published: ${paths
      .slice(0, 3)
      .map((p) => `${p.path} (${p.reason})`)
      .join("; ")}`,
    {
      paths: paths.slice(0, MAX_PATH_ERRORS),
      next: "Rename these files to plain relative paths (letters, digits, . _ - /), or leave them out",
    },
  );
}

function noEntryFile(def: ArtifactTypeDef): ApiError {
  const names = def.altSource ? `${def.sourcePath} or ${def.altSource.path}` : def.sourcePath;
  return new ApiError("invalid_input", `No ${names} at the top of the upload`, {
    reason: "no_entry_file",
    next: `Run tar from inside the build folder (the one with ${names} at its top)`,
  });
}

/** Text an HTML deck's version check keeps from what a request sends, before it reads R2. */
const MAX_KEPT_TEXT_BYTES = 4 * 1024 * 1024;

/** The title a page or doc names for itself: <title> of HTML, the first "# " line of Markdown. */
export function titleFromSource(
  def: ArtifactTypeDef,
  text: string,
  sourcePath?: string,
): string | null {
  return typeHooks(def).title(text, sourcePath);
}

/**
 * One attempt at writing a version. Every file is validated, hashed, then either referenced
 * (bytes the current version already has, or that this attempt already put) or put to R2 under
 * the attempt prefix. Only source candidates and text kept for publish warnings stay in memory.
 */
export class VersionStager implements Stager {
  readonly prefix: string;
  readonly artifactId: string;
  readonly def: ArtifactTypeDef;
  private readonly rel: string;
  private readonly entries = new Map<string, Entry>();
  private readonly reusable = new Map<string, Reusable>();
  private readonly missing: string[] = [];
  private readonly badPaths: { path: string; reason: string }[] = [];
  private readonly scanText = new Map<string, Uint8Array>();
  private scanBytes = 0;
  /** Bytes the type's version check reads (TypeHooks.keepsText), by raw path. */
  private readonly keptText = new Map<string, Uint8Array>();
  private keptTextBytes = 0;
  /** Where this version's source goes: the type's sourcePath, or its altSource (an HTML deck). */
  private sourcePath: string;
  private readonly unscanned: string[] = [];
  /**
   * Raw paths whose bytes this request carried (addFile only), for sensitive_file. Never filled by
   * addRef, addRefTyped, carry or carryCurrent: the server reports what a request sent, and makes
   * no claim about who chose a path that was carried or referenced.
   */
  private readonly sentPaths = new Set<string>();
  private readonly running = new Set<Promise<void>>();
  private inflightBytes = 0;
  private failure: unknown = null;
  private logicalBytes = 0;
  private writtenBytes = 0;
  private written = 0;
  private reused = 0;
  private aborted = false;
  /** Set synchronously by beginCommit: from then on abort() leaves the objects alone. */
  private committing = false;
  /** The staging_attempts row's insert, made once, before the first put. */
  private recorded: Promise<void> | null = null;
  /** Restore copies the old row's capabilities instead of parsing the source. */
  capabilitiesOverride: string | null | undefined;
  /** Restore returns no warnings. */
  scan = true;
  /**
   * The owner's free storage when the attempt began (bundles): a put that would go past it is
   * refused at once, so a refused or abandoned attempt never writes more than the quota allows.
   * The commit batch's quota guard stays the authority.
   */
  storageRoom: { limit: number; used: number } | null = null;

  constructor(
    private readonly ctx: Ctx,
    readonly target: VersionTarget,
    readonly current: VersionRow | null,
  ) {
    this.artifactId = target.mode === "publish" ? target.artifactId : target.artifact.id;
    this.def = requireTypeDef(target.mode === "publish" ? target.type : target.artifact.type);
    this.sourcePath = this.def.sourcePath;
    const expected = target.mode === "publish" ? 1 : target.artifact.currentVersion + 1;
    this.prefix = attemptPrefix(this.artifactId, expected);
    this.rel = relativePrefix(this.artifactId, this.prefix);
    if (current) {
      for (const e of parseManifest(current.manifest)) {
        if (this.def.reservedPaths.includes(e.path) || !e.sha256 || unservableLegacy(e)) continue;
        const storedAt = e.stored_at ?? this.originOf(current, e.path);
        if (!this.reusable.has(e.sha256)) {
          this.reusable.set(e.sha256, {
            stored_at: storedAt,
            size_bytes: e.size_bytes,
            content_type: e.content_type,
            ...(e.copied_from ? { copied_from: e.copied_from } : {}),
          });
        }
      }
    }
  }

  /** `stored_at` for a file stored under version `v`'s own prefix. */
  private originOf(v: Pick<VersionRow, "number" | "r2Prefix">, path: string): string {
    const storedAt = relativePrefix(this.artifactId, v.r2Prefix) + path;
    if (!validStoredAt(storedAt, v.number)) {
      throw new ApiError("internal", `Stored file ${path} has an unexpected location`);
    }
    return storedAt;
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
    if (this.aborted) throw new ApiError("internal", "This upload was abandoned");
  }

  /**
   * The top directory every file so far sits in, while a prefix strip is still possible: null
   * before the first file, false once a file sits at the root or in another directory.
   */
  private topDir: string | null | false = null;

  /** Track whether a prefix strip is still possible; flush held candidates when it is not. */
  private async noteTopDir(path: string): Promise<void> {
    if (this.topDir === false) return;
    const slash = path.indexOf("/");
    const dir = slash > 0 ? path.slice(0, slash + 1) : "";
    if (this.topDir === null && dir !== "") {
      this.topDir = dir;
      return;
    }
    if (dir !== "" && dir === this.topDir) return;
    this.topDir = false;
    // No strip can happen now: a held "<dir>/<source>" is an ordinary file. Write it.
    for (const e of this.entries.values()) {
      if (e.pending && !this.isSourcePath(e.path)) {
        const bytes = e.pending;
        e.pending = undefined;
        await this.put(e.path, bytes, e.content_type);
      }
    }
  }

  /** Whether `path` is one of the type's source files (sourcePath, or its altSource). */
  private isSourcePath(path: string): boolean {
    return path === this.def.sourcePath || path === this.def.altSource?.path;
  }

  /** The source at the root, or "<top dir>/<source>" while a prefix strip is still possible. */
  private isSourceCandidate(path: string): boolean {
    if (this.isSourcePath(path)) return true;
    if (typeof this.topDir !== "string") return false;
    return path.startsWith(this.topDir) && this.isSourcePath(path.slice(this.topDir.length));
  }

  private checkCount(): void {
    // The source is one of the entries; assets are the rest.
    let sources = 0;
    for (const p of [this.def.sourcePath, this.def.altSource?.path]) {
      if (p !== undefined && this.entries.has(p)) sources++;
    }
    const assets = this.entries.size - Math.min(1, sources);
    if (assets > this.ctx.config.maxAssetsPerVersion + 1) {
      throw tooManyAssets(this.ctx.config.maxAssetsPerVersion, assets);
    }
  }

  private countBytes(n: number): void {
    this.logicalBytes += n;
    if (this.logicalBytes > this.ctx.config.maxVersionBytes) {
      throw versionTooLarge(this.ctx.config.maxVersionBytes, [...this.entries.values()]);
    }
  }

  private keepForScan(path: string, contentType: string, bytes: Uint8Array): void {
    if (!this.scan || !SCAN_TYPES.test(contentType)) return;
    if (
      bytes.byteLength > LIMITS.maxScanFileBytes ||
      this.scanBytes + bytes.byteLength > LIMITS.maxScanBytes
    ) {
      this.unscanned.push(path);
      return;
    }
    this.scanBytes += bytes.byteLength;
    this.scanText.set(path, bytes);
  }

  /**
   * Validate a path once; false (and recorded) when it cannot be used. `check` runs the type's
   * asset rules between the path rules and the duplicate check, so an asset at a reserved path is
   * refused for what it is, not as a duplicate of the source.
   */
  private acceptPath(path: string, check?: () => void): boolean {
    const problem = pathProblem(path);
    if (problem) {
      this.badPaths.push({ path, reason: problem });
      return false;
    }
    check?.();
    if (this.entries.has(path)) {
      this.badPaths.push({ path, reason: "listed twice" });
      return false;
    }
    return true;
  }

  add(path: string, bytes: Uint8Array): Promise<void> {
    return this.addFile(path, bytes, { sourceAllowed: true });
  }

  /**
   * One file with its bytes. `sourceAllowed`: the bundle path, where the type's source file
   * arrives like any other file; inline assets may not use a reserved path. `expectedSha256`: a
   * hash the caller sent with the content, checked against the bytes.
   */
  async addFile(
    path: string,
    bytes: Uint8Array,
    opts: {
      sourceAllowed?: boolean;
      contentType?: string;
      expectedSha256?: string;
      copiedFrom?: CopiedFromEntry;
    } = {},
  ): Promise<void> {
    this.throwIfFailed();
    const isSource = !!opts.sourceAllowed && this.isSourcePath(path);
    const contentType = isSource
      ? sourceFileOf(this.def, path).contentType
      : assetContentType(path, opts.contentType);
    if (pathProblem(path) === null && opts.sourceAllowed) await this.noteTopDir(path);
    // A "<dir>/<source>" is checked at finish, once a strip has decided what it is.
    const possibleSource = !!opts.sourceAllowed && this.isSourceCandidate(path);
    const check =
      isSource || possibleSource ? undefined : () => checkAsset(this.def, path, contentType);
    if (!this.acceptPath(path, check)) return;
    const oversize = bytes.byteLength > this.def.maxSourceBytes;
    if (possibleSource && oversize && this.isSourcePath(path)) {
      throw sourceTooLarge(this.def.sourceLabel, this.def.maxSourceBytes, bytes.byteLength);
    }
    // Only a candidate that could still be the source is held in memory until finish. One past the
    // source limit goes out at once like any file: if a strip makes it the source, finish
    // refuses it for its size, and it never sits outside the in-flight budget meanwhile.
    const candidate = possibleSource && !oversize;
    const sha256 = await sha256Hex(bytes);
    if (opts.expectedSha256 !== undefined && opts.expectedSha256 !== sha256) {
      throw new ApiError("invalid_input", `Asset ${path} does not match its sha256`, {
        path,
        expected: opts.expectedSha256,
        actual: sha256,
        next: "Send the sha256 of the bytes you send, or leave sha256 out",
      });
    }
    const entry: Entry = {
      path,
      rawPath: path,
      size_bytes: bytes.byteLength,
      content_type: contentType,
      sha256,
      own: false,
      ...(opts.copiedFrom ? { copied_from: opts.copiedFrom, fixed: true } : {}),
    };
    this.entries.set(path, entry);
    // A copy was not sent by this request: the server makes no claim about who chose its path.
    if (this.scan && !opts.copiedFrom) this.sentPaths.add(path);
    this.checkCount();
    this.countBytes(bytes.byteLength);
    this.keepForScan(path, contentType, bytes);
    this.keepText(path, bytes);
    if (candidate) {
      // Written at finish, once the final source path is known (a prefix strip may move it).
      entry.own = true;
      entry.pending = bytes;
      return;
    }
    const origin = this.reusable.get(sha256);
    if (origin) {
      entry.stored_at = origin.stored_at;
      this.reused++;
      return;
    }
    entry.own = true;
    this.reusable.set(sha256, {
      stored_at: this.rel + path,
      size_bytes: bytes.byteLength,
      content_type: contentType,
    });
    await this.put(path, bytes, contentType);
  }

  /**
   * Keep the bytes of a file the type's version check reads (an HTML deck's slides), up to
   * MAX_KEPT_TEXT_BYTES; the check reads any other from R2. A path under one top directory may
   * lose it to a prefix strip, so the path without it counts too.
   */
  private keepText(path: string, bytes: Uint8Array): void {
    const keeps = typeHooks(this.def).keepsText;
    if (!this.scan || !keeps) return;
    const slash = path.indexOf("/");
    if (!keeps(path) && !(slash > 0 && keeps(path.slice(slash + 1)))) return;
    if (this.keptTextBytes + bytes.byteLength > MAX_KEPT_TEXT_BYTES) return;
    this.keptTextBytes += bytes.byteLength;
    this.keptText.set(path, bytes);
  }

  /** A staged file's text for the version check: kept bytes, held bytes, else its R2 object. */
  private async stagedText(e: Entry): Promise<string | null> {
    const kept = this.keptText.get(e.rawPath) ?? e.pending;
    if (kept) return decoder.decode(kept);
    const key =
      e.stored_at !== undefined
        ? `${artifactRoot(this.artifactId)}${e.stored_at}`
        : `${this.prefix}${e.rawPath}`;
    const obj = await this.ctx.env.FILES.get(key);
    return obj ? obj.text() : null;
  }

  /** Put the canonical form of a source candidate in place of the bytes that arrived. */
  private async replacePending(e: Entry, text: string): Promise<void> {
    const bytes = encoder.encode(text);
    if (bytes.byteLength > this.def.maxSourceBytes) {
      throw sourceTooLarge(this.def.sourceLabel, this.def.maxSourceBytes, bytes.byteLength);
    }
    this.logicalBytes += bytes.byteLength - e.size_bytes;
    e.size_bytes = bytes.byteLength;
    e.sha256 = await sha256Hex(bytes);
    e.pending = bytes;
  }

  /**
   * The type's source text (inline publish, update and restore). `path`: where it is stored, for a
   * restore, which keeps the old version's file (a deck's format is its file); else the text says.
   */
  async addSource(text: string | Uint8Array, path?: string): Promise<void> {
    const bytes = typeof text === "string" ? encoder.encode(text) : text;
    if (bytes.byteLength > this.def.maxSourceBytes) {
      throw sourceTooLarge(this.def.sourceLabel, this.def.maxSourceBytes, bytes.byteLength);
    }
    // A type with a second source format stores the text where its format says (an HTML deck's
    // index is deck.json, a Markdown deck slides.md).
    const at =
      path !== undefined && this.isSourcePath(path) ? path : sourcePathForText(this.def, bytes);
    await this.addFile(at, bytes, { sourceAllowed: true });
  }

  addRef(path: string, sha256: string): void {
    this.addRefTyped(path, sha256);
  }

  addCopy(
    path: string,
    bytes: Uint8Array,
    contentType: string,
    from: CopiedFromEntry,
  ): Promise<void> {
    return this.addFile(path, bytes, { contentType, copiedFrom: from });
  }

  /** `{path, sha256}`, with the content type the caller named for an unknown extension. */
  addRefTyped(path: string, sha256: string, namedType?: string): void {
    this.throwIfFailed();
    const origin = this.reusable.get(sha256);
    const contentType = assetContentType(path, namedType ?? origin?.content_type);
    if (!this.acceptPath(path, () => checkAsset(this.def, path, contentType))) return;
    if (!origin) {
      this.missing.push(path);
      return;
    }
    this.entries.set(path, {
      path,
      rawPath: path,
      size_bytes: origin.size_bytes,
      content_type: contentType,
      sha256,
      stored_at: origin.stored_at,
      // The bytes are the copy's: they keep the record of where they came from.
      ...(origin.copied_from ? { copied_from: origin.copied_from } : {}),
      own: false,
    });
    this.checkCount();
    this.countBytes(origin.size_bytes);
    this.reused++;
  }

  /**
   * Carry one entry of a stored version forward unchanged: a reference, no R2 operation. A legacy
   * entry whose path the content host never served (`a//b.js`, `img/`) is dropped, not carried.
   */
  carry(from: Pick<VersionRow, "number" | "r2Prefix">, e: ManifestEntry): void {
    this.throwIfFailed();
    if (unservableLegacy(e)) return;
    if (this.entries.has(e.path)) {
      this.badPaths.push({ path: e.path, reason: "listed twice" });
      return;
    }
    const storedAt = e.stored_at ?? this.originOf(from, e.path);
    if (!validStoredAt(storedAt, from.number)) {
      throw new ApiError("internal", `Stored file ${e.path} has an unexpected location`);
    }
    this.entries.set(e.path, {
      path: e.path,
      rawPath: e.path,
      size_bytes: e.size_bytes,
      content_type: e.content_type,
      ...(e.sha256 ? { sha256: e.sha256 } : {}),
      stored_at: storedAt,
      // A copied file keeps the record of where it came from.
      ...(e.copied_from ? { copied_from: e.copied_from } : {}),
      own: false,
    });
    this.checkCount();
    this.countBytes(e.size_bytes);
    this.reused++;
  }

  /**
   * Carry every non-reserved file of the current version (an update that sends no assets), except
   * the paths in `except` (copies this update makes in their place).
   */
  carryCurrent(except?: ReadonlySet<string>): void {
    if (!this.current) return;
    // A type whose source changed format keeps only the files the new one holds (TypeHooks.carries).
    const carries = typeHooks(this.def).carries;
    const source = [...this.entries.values()].find((e) => this.isSourcePath(e.path));
    for (const e of parseManifest(this.current.manifest)) {
      if (this.def.reservedPaths.includes(e.path) || except?.has(e.path)) continue;
      if (carries && source && !carries(source.path, e.path, e.content_type)) continue;
      this.carry(this.current, e);
    }
  }

  /**
   * An update that sent assets: carry the current version's files the list left out that the type
   * keeps (TypeHooks.impliedFiles: an HTML deck's other slides and files). Called once the sent
   * files and copies are staged, before finish. No R2 operation: each is a reference.
   */
  async carryImplied(sourceText: string): Promise<void> {
    const hook = typeHooks(this.def).impliedFiles;
    const current = this.current;
    if (!hook || !current) return;
    const stored = new Map<string, ManifestEntry>();
    for (const e of parseManifest(current.manifest)) {
      if (!this.def.reservedPaths.includes(e.path) && !unservableLegacy(e)) stored.set(e.path, e);
    }
    const sent = new Map<string, { size: number }>();
    for (const e of this.entries.values()) sent.set(e.path, { size: e.size_bytes });
    const paths = await hook({
      text: sourceText,
      sourcePath: sourcePathForText(this.def, sourceText),
      sent,
      current: new Map([...stored].map(([p, e]) => [p, { size: e.size_bytes }])),
    });
    for (const p of paths) {
      const m = stored.get(p);
      if (m && !this.entries.has(p)) this.carry(current, m);
    }
  }

  async reserve(size: number): Promise<void> {
    while (this.running.size > 0 && this.inflightBytes + size > LIMITS.bundleInFlightBytes) {
      await Promise.race(this.running);
    }
    this.throwIfFailed();
  }

  /** Record this attempt's prefix (staging_attempts) once; every put waits for it. */
  private record(): Promise<void> {
    this.recorded ??= recordAttempt(this.ctx.env.DB, this.prefix, this.artifactId);
    return this.recorded;
  }

  private async put(path: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const size = bytes.byteLength;
    // An attempt abandoned by now never records a row; one recorded is waited for by discard().
    this.throwIfFailed();
    await this.record();
    while (
      this.running.size > 0 &&
      (this.inflightBytes + size > LIMITS.bundleInFlightBytes ||
        this.running.size >= MAX_PARALLEL_PUTS)
    ) {
      await Promise.race(this.running);
    }
    this.throwIfFailed();
    const room = this.storageRoom;
    if (room && room.used + this.writtenBytes + size > room.limit) {
      throw storageError(room.limit, room.used, this.writtenBytes + size);
    }
    this.inflightBytes += size;
    this.written++;
    this.writtenBytes += size;
    const p: Promise<void> = this.ctx.env.FILES.put(this.prefix + path, bytes, {
      httpMetadata: { contentType },
    })
      .then(
        () => undefined,
        (e: unknown) => {
          this.failure ??= e;
        },
      )
      .finally(() => {
        this.inflightBytes -= size;
        this.running.delete(p);
      });
    this.running.add(p);
  }

  /** Wait for every running put; then throw the first failure, if any. */
  private async settle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
    if (this.failure) throw this.failure;
  }

  async finish(opts: { stripPrefix?: string } = {}): Promise<StagedVersion> {
    await this.settle();
    this.throwIfFailed();
    if (this.badPaths.length > 0) throw pathError(this.badPaths);
    const def = this.def;
    const list = [...this.entries.values()];

    const strip = opts.stripPrefix;
    if (strip) {
      if (!strip.endsWith("/") || pathProblem(strip.slice(0, -1)) !== null) {
        throw new ApiError("internal", "Bad prefix to strip");
      }
      // Copies (addCopy) arrive at their final path: a strip applies to the bundle's files only.
      if (list.some((e) => !e.fixed && !e.path.startsWith(strip))) throw noEntryFile(def);
      for (const e of list) {
        if (e.fixed) continue;
        e.path = e.path.slice(strip.length);
        // Already written under its raw path: point at that object, never rename it.
        if (e.own && !e.pending && e.stored_at === undefined) e.stored_at = this.rel + e.rawPath;
      }
      // Final paths are checked again: they decide reserved paths and the source.
      const seen = new Set<string>();
      for (const e of list) {
        const problem = pathProblem(e.path);
        if (problem) this.badPaths.push({ path: e.path, reason: problem });
        else if (seen.has(e.path)) this.badPaths.push({ path: e.path, reason: "listed twice" });
        seen.add(e.path);
      }
      if (this.badPaths.length > 0) throw pathError(this.badPaths);
    }

    // Two artifacts' copies in one ds/<folder>/, one of them new: refused before anything commits.
    const clash = copyFolderClash(list.map((e) => ({ ...e, fresh: e.fixed === true })));
    if (clash) throw copyFolderError(clash.folder);
    const sources = list.filter((e) => this.isSourcePath(e.path));
    if (sources.length > 1) {
      throw new ApiError(
        "invalid_input",
        `A version holds ${def.sourcePath} or ${def.altSource?.path}, not both`,
        { type: def.id, reason: "two_sources" },
      );
    }
    const source = sources[0];
    if (source) this.sourcePath = source.path;
    if (source && !source.pending && source.size_bytes > def.maxSourceBytes) {
      throw sourceTooLarge(def.sourceLabel, def.maxSourceBytes, source.size_bytes);
    }
    if (!source?.pending) throw noEntryFile(def);
    for (const e of list) {
      if (e !== source) checkAsset(def, e.path, e.content_type);
    }
    if (this.missing.length > 0) {
      throw new ApiError(
        "invalid_input",
        `${this.missing.length} asset${this.missing.length === 1 ? "" : "s"} reuse files this artifact does not have; send their content`,
        {
          missing_paths: this.missing.slice(0, 100),
          next: "Send these assets with content (and sha256 if you like); sha256 alone only reuses files the artifact's current version has",
        },
      );
    }
    const assetCount = list.length - 1;
    if (assetCount > this.ctx.config.maxAssetsPerVersion) {
      throw tooManyAssets(this.ctx.config.maxAssetsPerVersion, assetCount);
    }
    if (this.logicalBytes > this.ctx.config.maxVersionBytes) {
      throw versionTooLarge(this.ctx.config.maxVersionBytes, list);
    }
    if (source.size_bytes > def.maxSourceBytes) {
      throw sourceTooLarge(def.sourceLabel, def.maxSourceBytes, source.size_bytes);
    }
    const sentText = decoder.decode(source.pending);
    // A doc's source must be Markdown, never a whole HTML document (the bundle path included). A
    // type that stores one canonical spelling (a sheet) stores that, here as inline.
    const sourceText = resolveSource(
      { type: def.id, [def.sourceField]: sentText },
      null,
      source.path,
    ).text;
    if (sourceText !== sentText) await this.replacePending(source, sourceText);
    source.content_type = sourceFileOf(def, source.path).contentType;

    // The type's check of the version's files together (an HTML deck's slides), before the source
    // is written. A restore copies stored files without checking them again.
    let versionWarnings: PublishWarning[] = [];
    const checkVersion = typeHooks(def).validateVersion;
    if (this.scan && checkVersion) {
      const byPath = new Map(list.map((e) => [e.path, e]));
      versionWarnings = await checkVersion({
        def,
        text: sourceText,
        sourcePath: source.path,
        files: list.map((e) => ({
          path: e.path,
          contentType: e.content_type,
          size: e.size_bytes,
        })),
        read: (path) => {
          const e = byPath.get(path);
          if (!e) return Promise.resolve(null);
          return e === source ? Promise.resolve(sourceText) : this.stagedText(e);
        },
      });
    }
    this.keptText.clear();

    // The source under its own prefix; other source candidates under their final path.
    for (const e of list) {
      if (!e.pending) continue;
      const bytes = e.pending;
      e.pending = undefined;
      await this.put(e.path, bytes, e.content_type);
      if (e !== source) {
        this.reusable.set(e.sha256 as string, {
          stored_at: this.rel + e.path,
          size_bytes: e.size_bytes,
          content_type: e.content_type,
        });
      }
    }
    await this.settle();
    // The commit needs the row; every attempt that reaches here has put its source, so this only
    // waits for the insert.
    await this.record();
    // An abort while the last puts settled (a client disconnect) wins: never stage a version
    // whose objects are being deleted.
    this.throwIfFailed();

    const entries: ManifestEntry[] = list.map((e) => ({
      path: e.path,
      size_bytes: e.size_bytes,
      content_type: e.content_type,
      ...(e.sha256 ? { sha256: e.sha256 } : {}),
      ...(e.stored_at !== undefined ? { stored_at: e.stored_at } : {}),
      ...(e.copied_from ? { copied_from: e.copied_from } : {}),
    }));
    // Source first, then the files in the order they arrived.
    const src = this.sourcePath;
    entries.sort((a, b) => (a.path === src ? -1 : b.path === src ? 1 : 0));

    const capabilities =
      this.capabilitiesOverride !== undefined
        ? this.capabilitiesOverride
        : typeHooks(def).capabilities(sourceText);

    let warnings: PublishWarning[] = [];
    if (this.scan) {
      const byRaw = new Map(list.map((e) => [e.rawPath, e.path]));
      const left = new Set(this.unscanned);
      // Text files whose bytes this request did not carry: reused by {path, sha256} or carried.
      const reused = list
        .filter(
          (e) =>
            e !== source &&
            SCAN_TYPES.test(e.content_type) &&
            !this.scanText.has(e.rawPath) &&
            !left.has(e.rawPath),
        )
        .map((e) => e.path);
      const files: FileEntry[] = [];
      // The files the type's version check read (an HTML deck's slides, whose paths are the deck
      // root's, not their own folder's) are left to it.
      const checked = checkVersion ? typeHooks(def).keepsText : undefined;
      for (const [raw, bytes] of this.scanText) {
        const e = this.entries.get(raw);
        if (!e) continue;
        const path = byRaw.get(raw) ?? raw;
        if (checked?.(path) && source.path !== def.sourcePath) continue;
        files.push({ path, bytes, contentType: e.content_type });
      }
      const manifestPaths = new Set(entries.map((e) => e.path));
      // Per-type warnings about the source (services/artifactTypes/<type>.ts), capped with the
      // reference warnings: the type's own source checks first (sourceWarnings), the ones that
      // read other artifacts after the reference warnings (publishWarnings).
      // Both are advisory: a hook that throws becomes a not_scanned note, never a failed publish.
      const typedSource = { def, text: sourceText, paths: manifestPaths, sourcePath: source.path };
      const extra = await typePublishWarnings(this.ctx, typedSource);
      warnings = scanPublish({
        files,
        manifestPaths,
        sources: contentSources(this.ctx.config),
        // A type whose page shows author HTML only in opaque frames (a design's artboards) is
        // checked as opaque isolation would check it, whatever the instance runs.
        isolation: def.opaqueFrames ? "opaque" : this.ctx.config.contentIsolation,
        ...(def.opaqueFrames ? { opaqueReason: "artboard" as const } : {}),
        sent: [...this.sentPaths].map((p) => byRaw.get(p) ?? p),
        unscanned: this.unscanned.map((p) => byRaw.get(p) ?? p),
        reused,
        typed: [...versionWarnings, ...typeSourceWarnings(typedSource)],
        extra,
      });
      this.scanText.clear();
    }

    const staged: StagedVersion = {
      prefix: this.prefix,
      entries,
      logicalBytes: this.logicalBytes,
      writtenBytes: this.writtenBytes,
      written: this.written,
      reused: this.reused,
    };
    const named = this.target.mode === "publish" ? this.target.title : undefined;
    stagedExtras.set(staged, {
      stager: this,
      capabilities,
      title: named || titleFromSource(def, sourceText, source.path) || "Untitled",
      warnings,
    });
    return staged;
  }

  /**
   * The point of no abort, taken synchronously right before the commit's first await: refuses an
   * attempt already aborted, and from then on abort() is a no-op. Without an await between the
   * check and the set, an abort and a commit cannot interleave.
   */
  beginCommit(): void {
    this.throwIfFailed();
    this.committing = true;
  }

  async abort(): Promise<void> {
    if (this.committing) return;
    await this.discard();
  }

  /**
   * Delete this attempt's objects whatever the state (the commit's own failure path), then its
   * row. The row is claimed first (services/attempts.ts), so a commit batch D1 applies late is
   * refused from then on; when a version names the prefix, a late batch has already committed and
   * the objects stay. A row removed by a delete or takedown while this attempt still put files is
   * parked again and its objects go. A failed delete throws and leaves the claimed row, so the
   * scheduled sweep finishes the job.
   */
  async discard(): Promise<void> {
    this.aborted = true;
    this.committing = false;
    // A put whose call is under way registers itself synchronously; let it, then wait for all.
    await Promise.resolve();
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
    // Every put waits for the row's insert, so an attempt that never recorded one put nothing.
    if (!this.recorded) return;
    // A failed insert let no put through either.
    if (
      !(await this.recorded.then(
        () => true,
        () => false,
      ))
    )
      return;
    if (!(await claimAttempt(this.ctx.env.DB, this.prefix, this.artifactId, Date.now()))) return;
    await deletePrefix(this.ctx.env.FILES, this.prefix);
    await forgetAttempt(this.ctx.env.DB, this.prefix);
  }
}

async function currentVersionRow(ctx: Ctx, target: VersionTarget): Promise<VersionRow | null> {
  if (target.mode !== "update" || target.artifact.currentVersion < 1) return null;
  return getVersionRow(ctx, target.artifact.id, target.artifact.currentVersion);
}

/** A stager with the inline and restore helpers (addSource, addFile, carry). */
export async function openVersionStager(ctx: Ctx, target: VersionTarget): Promise<VersionStager> {
  return new VersionStager(ctx, target, await currentVersionRow(ctx, target));
}

/**
 * `storageRoom`: the owner's quota and use when the attempt began; puts past it are refused while
 * streaming instead of only at commit (the bundle path).
 */
export async function openStager(
  ctx: Ctx,
  target: VersionTarget,
  opts: { storageRoom?: { limit: number; used: number } } = {},
): Promise<Stager> {
  const s = await openVersionStager(ctx, target);
  s.storageRoom = opts.storageRoom ?? null;
  return s;
}

// ---------- the commit ----------

export interface CommitOptions {
  ticketId?: string;
  /**
   * With `ticketId`: the bundle request's receiving lease. The batch also requires that lease to be
   * held and unexpired by D1's clock, so once the upload's status reads `open` again (the lease
   * ran out) that request can no longer commit.
   */
  receivingClaim?: string;
  /** Publish only: the new artifact's visibility and password hash (default allowlist). */
  visibility?: Visibility;
  passwordHash?: string | null;
  restoredFrom?: number | null;
  /**
   * A checkpoint of a doc's live draft (services/live.ts): it is the draft, so it carries no
   * live_draft warning.
   */
  liveCheckpoint?: boolean;
}

const QUOTA_GUARD = `(SELECT coalesce(sum(coalesce(v.stored_bytes, v.size_bytes)), 0) FROM versions v
    JOIN artifacts x ON x.id = v.artifact_id WHERE x.owner_id = ? AND x.deleted_at IS NULL) + ? <= ?`;
// The ticket is open and unexpired, and the connection that minted it is still live: revoking a
// connection while its bundle streams stops the commit, in the same transaction.
const TICKET_GUARD = `EXISTS (SELECT 1 FROM upload_tickets t WHERE t.id = ? AND t.state = 'open' AND t.expires_at > ?
    AND (t.connection_id IS NULL OR EXISTS (SELECT 1 FROM agent_connections c
          WHERE c.id = t.connection_id AND c.user_id = t.user_id AND c.revoked_at IS NULL)))`;

/** D1's clock as an ISO time (the format of receiving_until), read where the statement runs. */
export const DB_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const LEASE_GUARD = `EXISTS (SELECT 1 FROM upload_tickets l WHERE l.id = ? AND l.receiving_claim = ?
    AND l.receiving_until > ${DB_NOW})`;

/** A bundle request whose receiving lease ran out before it could commit. */
export function uploadTooSlow(): ApiError {
  return new ApiError(
    "invalid_input",
    `The bundle took longer than ${TTL.uploadReceivingMs / 60_000} minutes to arrive`,
    {
      reason: "upload_too_slow",
      next: "Send it again on a faster connection (the ticket keeps its remaining attempts), and leave out files the page does not load",
    },
  );
}

/** Bytes counted against the owner's storage quota (live artifacts, stored bytes). */
export async function storageUsed(ctx: Ctx, ownerId: string): Promise<number> {
  const row = await ctx.env.DB.prepare(
    `SELECT coalesce(sum(coalesce(v.stored_bytes, v.size_bytes)), 0) AS used FROM versions v
       JOIN artifacts a ON a.id = v.artifact_id
      WHERE a.owner_id = ?1 AND a.deleted_at IS NULL`,
  )
    .bind(ownerId)
    .first<{ used: number }>();
  return row?.used ?? 0;
}

export function storageError(limit: number, used: number, adding: number): ApiError {
  return new ApiError(
    "quota_exceeded",
    `Storage limit reached (${Math.round(limit / 1024 / 1024)} MB). Delete artifacts to free space.`,
    {
      limit_bytes: limit,
      used_bytes: used,
      adding_bytes: adding,
      next: "Delete artifacts you no longer need; unchanged files sent as {path, sha256} add nothing",
    },
  );
}

/**
 * A manifest entry written before stored_at whose path the current ASSET_PATH_RE refuses. Older
 * releases accepted such paths (`a//b.js`, `img/`), but the content host never served them, so a
 * carry-forward or a restore leaves them out rather than failing on them.
 */
export function unservableLegacy(e: ManifestEntry): boolean {
  return (
    e.stored_at === undefined &&
    (e.path.length > LIMITS.maxAssetPathLength || !ASSET_PATH_RE.test(e.path))
  );
}

export function slugify(title: string): string {
  const base = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  const suffix = randomString(10, "abcdefghijklmnopqrstuvwxyz0123456789");
  return base ? `${base}-${suffix}` : suffix;
}

/** How long a version row above current_version must have sat before it counts as an orphan. */
const ORPHAN_AGE_MS = 10 * 60 * 1000;

/**
 * One guarded D1 batch: the artifact row (publish), the version row, the current_version advance
 * and, with `ticketId`, the upload ticket's `open -> used`. Aborts the stager on failure.
 */
export async function commitStaged(
  ctx: Ctx,
  target: VersionTarget,
  staged: StagedVersion,
  opts?: { ticketId?: string; receivingClaim?: string },
): Promise<PublishResult> {
  return commitVersion(ctx, target, staged, opts ?? {});
}

/**
 * Errors after which the batch may have committed: the attempt's objects are kept (a version row
 * may name them), and the scheduled staging sweep removes them later if none does.
 */
const keepObjects = new WeakSet<object>();

export async function commitVersion(
  ctx: Ctx,
  target: VersionTarget,
  staged: StagedVersion,
  opts: CommitOptions,
): Promise<PublishResult> {
  const extra = stagedExtras.get(staged);
  if (!extra) throw new ApiError("internal", "Version was not staged");
  // Synchronous, before any await: an attempt aborted by now (a client disconnect) never commits,
  // and one that commits can no longer be aborted.
  extra.stager.beginCommit();
  let result: PublishResult;
  try {
    result = await commitOnce(ctx, target, staged, extra, opts);
  } catch (e) {
    if (!(typeof e === "object" && e !== null && keepObjects.has(e))) {
      await extra.stager.discard().catch(() => undefined);
    }
    throw e;
  }
  // After the batch and outside its error handling, never tied to the request: the version
  // exists even if the client left, and nothing here can make the commit look failed.
  try {
    scheduleThumbnail(ctx, result.id, result.version);
  } catch {
    // A thumbnail is optional; a reader starts the capture later.
  }
  // Open views of the artifact follow the new version (live views, rooms/notify.ts).
  if (target.mode === "update") {
    try {
      const data = versionCapabilities({ capabilities: extra.capabilities })?.data === true;
      notifyViewers(ctx, result.id, { version: result.version, data });
    } catch {
      // Best effort; the room's alarm sends a lost version within a minute.
    }
  }
  // Room notifications and per-type publish warnings (services/artifactTypes/<type>.ts).
  const def = extra.stager.def;
  const afterCommit = typeHooks(def).afterCommit;
  if (afterCommit) {
    const source = staged.entries.find((e) => e.path === def.sourcePath);
    const alt = def.altSource && staged.entries.some((e) => e.path === def.altSource?.path);
    result = await afterCommit(ctx, {
      def,
      result,
      capabilities: extra.capabilities,
      update: target.mode === "update",
      sourceSha256: source?.sha256 ?? null,
      sourcePath: alt && !source && def.altSource ? def.altSource.path : def.sourcePath,
      liveCheckpoint: opts.liveCheckpoint === true,
      restored: opts.restoredFrom != null,
    });
  }
  return result;
}

/**
 * After DB.batch threw something other than a UNIQUE violation (a lost connection, a timeout),
 * whether the version row exists: D1 can report an error for a transaction it applied. Null when
 * that cannot be read either.
 */
async function versionLanded(DB: D1Database, versionId: string): Promise<boolean | null> {
  try {
    return (
      (await DB.prepare("SELECT 1 AS one FROM versions WHERE id = ?").bind(versionId).first()) !==
      null
    );
  } catch {
    return null;
  }
}

async function commitOnce(
  ctx: Ctx,
  target: VersionTarget,
  staged: StagedVersion,
  extra: StagedExtra,
  opts: CommitOptions,
): Promise<PublishResult> {
  const actor = requireActor(ctx);
  const DB = ctx.env.DB;
  const def = extra.stager.def;
  const artifactId = extra.stager.artifactId;
  const manifest = JSON.stringify(staged.entries);

  let ownerId: string;
  let slug: string;
  let artifactLimit = 0;
  let visibility: Visibility;
  if (target.mode === "publish") {
    const user = await getUserById(ctx.db, actor.userId);
    if (!user) throw unauthorized();
    ownerId = user.id;
    artifactLimit = artifactLimitFor(ctx.config, user);
    slug = slugify(extra.title);
    visibility = opts.visibility ?? "allowlist";
  } else {
    ownerId = target.artifact.ownerId;
    slug = target.artifact.slug;
    visibility = target.artifact.visibility;
  }
  const limit = await storageLimitOf(ctx, ownerId);
  let base = target.mode === "publish" ? 0 : (target.baseVersion ?? target.artifact.currentVersion);
  let orphanCleared = false;

  for (let attempt = 0; attempt < 8; attempt++) {
    const now = nowIso();
    const n = base + 1;
    const versionId = newId();
    const leased = opts.ticketId !== undefined && opts.receivingClaim !== undefined;
    const ticketBinds = opts.ticketId
      ? [opts.ticketId, now, ...(leased ? [opts.ticketId, opts.receivingClaim] : [])]
      : [];
    const ticketClause = opts.ticketId
      ? ` AND ${TICKET_GUARD}${leased ? ` AND ${LEASE_GUARD}` : ""}`
      : "";
    // The attempt's row must still be there (the scheduled sweep has not claimed it): the version
    // and the artifact row depend on it, and the batch deletes it.
    const cutoff = attemptCutoff(Date.now());
    const attemptBinds = [staged.prefix, cutoff];
    const stmts: D1PreparedStatement[] = [];
    if (target.mode === "publish") {
      stmts.push(
        DB.prepare(
          `INSERT INTO artifacts (id, owner_id, slug, title, current_version, visibility, password_hash,
             access_epoch, created_at, updated_at, type, category, category_key, editing)
           SELECT ?, ?, ?, ?, 0, ?, ?, 1, ?, ?, ?, ?, ?, ?
            WHERE (SELECT count(*) FROM artifacts WHERE owner_id = ? AND deleted_at IS NULL) < ?
              AND ${QUOTA_GUARD}${ticketClause} AND ${ATTEMPT_GUARD}`,
        ).bind(
          artifactId,
          ownerId,
          slug,
          extra.title,
          visibility,
          opts.passwordHash ?? null,
          now,
          now,
          def.id,
          target.category ?? null,
          // A new artifact is never shared: its review columns start NULL (pending in a shared
          // category, whoever filed it).
          keyOf(target.category),
          target.editing === "code" ? "code" : null,
          ownerId,
          artifactLimit,
          ownerId,
          staged.writtenBytes,
          limit,
          ...ticketBinds,
          ...attemptBinds,
        ),
      );
    }
    const versionIndex = stmts.length;
    stmts.push(
      DB.prepare(
        `INSERT INTO versions (id, artifact_id, number, r2_prefix, size_bytes, stored_bytes, manifest,
           created_by_user, created_by_connection, note, restored_from, created_at, capabilities)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND deleted_at IS NULL
                          AND taken_down_at IS NULL AND current_version = ?)
            AND ${QUOTA_GUARD}${ticketClause} AND ${ATTEMPT_GUARD}`,
      ).bind(
        versionId,
        artifactId,
        n,
        staged.prefix,
        staged.logicalBytes,
        staged.writtenBytes,
        manifest,
        actor.userId,
        actor.connectionId,
        target.note ?? null,
        opts.restoredFrom ?? null,
        now,
        extra.capabilities,
        artifactId,
        base,
        ownerId,
        staged.writtenBytes,
        limit,
        ...ticketBinds,
        ...attemptBinds,
      ),
    );
    stmts.push(
      DB.prepare(
        `UPDATE artifacts SET current_version = ?, updated_at = ?
          WHERE id = ? AND current_version = ? AND EXISTS (SELECT 1 FROM versions WHERE id = ?)`,
      ).bind(n, now, artifactId, base, versionId),
    );
    if (target.mode === "update" && target.editing !== undefined) {
      // Where it is edited commits with the version, behind the same guards (docs/spec.md
      // "Published from code"): whoever may publish the version may say so.
      stmts.push(
        DB.prepare(
          "UPDATE artifacts SET editing = ? WHERE id = ? AND EXISTS (SELECT 1 FROM versions WHERE id = ?)",
        ).bind(target.editing === "code" ? "code" : null, artifactId, versionId),
      );
    }
    if (target.mode === "update" && target.category !== undefined) {
      // The category commits with the version, behind the same guards: a stale or failed commit
      // changes neither. Scoped to the actor's own row as well as the policy check before it. A
      // move to another key leaves the artifact unreviewed (categories.ts CATEGORY_SET): filing
      // never shares, and the old share's people lose it at once.
      stmts.push(
        DB.prepare(
          `UPDATE artifacts SET ${CATEGORY_SET}
            WHERE id = ?3 AND owner_id = ?4 AND EXISTS (SELECT 1 FROM versions WHERE id = ?5)`,
        ).bind(target.category, keyOf(target.category), artifactId, actor.userId, versionId),
      );
      if (leavesShare(target.artifact, keyOf(target.category))) {
        stmts.push(prunePersonalCategories(DB, { artifactId }));
      }
    }
    if (opts.ticketId) {
      stmts.push(
        DB.prepare(
          `UPDATE upload_tickets SET state = 'used', result_artifact_id = ?, result_version = ?,
             used_at = ?, receiving_until = NULL
           WHERE id = ? AND state = 'open' AND EXISTS (SELECT 1 FROM versions WHERE id = ?)`,
        ).bind(artifactId, n, now, opts.ticketId, versionId),
      );
    }
    stmts.push(
      DB.prepare(
        "DELETE FROM staging_attempts WHERE prefix = ? AND EXISTS (SELECT 1 FROM versions WHERE id = ?)",
      ).bind(staged.prefix, versionId),
    );

    const committed = (): PublishResult => ({
      id: artifactId,
      slug,
      type: def.id,
      version: n,
      url: appUrl(ctx.config, `/a/${slug}`),
      content_url: `${contentOrigin(ctx.config, artifactId)}/`,
      visibility,
      warnings: extra.warnings,
      stored: {
        files: staged.entries.length,
        written: staged.written,
        reused: staged.reused,
        bytes: staged.logicalBytes,
        bytes_written: staged.writtenBytes,
      },
    });

    let results: D1Result[];
    try {
      results = await DB.batch(stmts);
    } catch (e) {
      if (!isUniqueViolation(e)) {
        // The batch is one transaction: the version row exists exactly when it all applied.
        const landed = await versionLanded(DB, versionId);
        if (landed) return committed();
        if (landed === null) {
          // Unknown outcome: never delete objects a live version may name.
          if (typeof e === "object" && e !== null) {
            keepObjects.add(e);
            throw e;
          }
          const wrapped = new Error(String(e));
          keepObjects.add(wrapped);
          throw wrapped;
        }
        throw e;
      }
      const msg = String((e as { message?: unknown }).message ?? e);
      if (target.mode === "publish" && msg.includes("slug")) {
        slug = slugify(`${extra.title} ${randomString(4, "abcdefghijklmnopqrstuvwxyz")}`);
        continue;
      }
      // UNIQUE(artifact_id, number): only a version row left by the old write order can hold a
      // number above current_version.
      const orphan = await DB.prepare(
        `SELECT v.id AS id, v.r2_prefix AS prefix, v.created_at AS created_at, a.current_version AS cur
           FROM versions v JOIN artifacts a ON a.id = v.artifact_id
          WHERE v.artifact_id = ? AND v.number = ?`,
      )
        .bind(artifactId, n)
        .first<{ id: string; prefix: string; created_at: string; cur: number }>();
      if (
        orphan &&
        n > orphan.cur &&
        !orphanCleared &&
        Date.now() - Date.parse(orphan.created_at) > ORPHAN_AGE_MS &&
        orphan.prefix.startsWith(`artifacts/${artifactId}/`) &&
        orphan.prefix !== `artifacts/${artifactId}/`
      ) {
        orphanCleared = true;
        await deletePrefix(ctx.env.FILES, orphan.prefix);
        await DB.prepare(
          `DELETE FROM versions WHERE id = ? AND number > (SELECT current_version FROM artifacts WHERE id = ?)`,
        )
          .bind(orphan.id, artifactId)
          .run();
        continue;
      }
      if (
        orphan &&
        n <= orphan.cur &&
        target.mode === "update" &&
        target.baseVersion === undefined
      ) {
        base = orphan.cur;
        continue;
      }
      if (
        target.mode === "update" &&
        target.baseVersion !== undefined &&
        orphan &&
        n <= orphan.cur
      ) {
        throw conflictError(target.baseVersion, orphan.cur);
      }
      throw new ApiError("conflict", "Another version is being written; try again shortly", {
        next: "Read the artifact again (get_artifact) and resend with base_version",
      });
    }

    if ((results[versionIndex]?.meta.changes ?? 0) === 1) {
      // Over-notifying is harmless: the room re-checks the epoch.
      if (
        target.mode === "update" &&
        target.category !== undefined &&
        leavesShare(target.artifact, keyOf(target.category))
      ) {
        notifyRoom(ctx, artifactId, "revoke");
      }
      return committed();
    }

    // Nothing was written. Name the cause.
    if (opts.ticketId) {
      const t = await DB.prepare(
        `SELECT t.state, t.expires_at, t.result_artifact_id, t.result_version,
                (t.connection_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_connections c
                   WHERE c.id = t.connection_id AND c.user_id = t.user_id AND c.revoked_at IS NULL))
                  AS revoked
           FROM upload_tickets t WHERE t.id = ?`,
      )
        .bind(opts.ticketId)
        .first<{
          state: string;
          expires_at: string;
          result_artifact_id: string | null;
          result_version: number | null;
          revoked: number;
        }>();
      if (!t) throw notFound("Upload");
      if (t.state === "used") {
        throw new ApiError("conflict", "This upload was already used", {
          reason: "upload_used",
          ...(t.result_version !== null ? { version: t.result_version } : {}),
          next: "Call start_upload again for another change",
        });
      }
      if (t.state === "dead") {
        throw new ApiError("conflict", "This upload can no longer be used", {
          reason: "upload_dead",
          next: "Call start_upload again",
        });
      }
      if (t.expires_at <= now) {
        throw new ApiError("invalid_input", "This upload expired", {
          reason: "upload_expired",
          next: "Call start_upload again",
        });
      }
      if (t.revoked) throw unauthorized("The connection that started this upload was revoked");
      if (opts.receivingClaim !== undefined) {
        const lease = await DB.prepare(
          `SELECT 1 AS one FROM upload_tickets WHERE id = ? AND receiving_claim = ?
            AND receiving_until > ${DB_NOW}`,
        )
          .bind(opts.ticketId, opts.receivingClaim)
          .first();
        if (!lease) throw uploadTooSlow();
      }
    }
    // A takedown or a delete also claims the attempt's row, so name those before the row.
    const art =
      target.mode === "update"
        ? await DB.prepare(
            "SELECT current_version AS cur, deleted_at AS deleted, taken_down_at AS down FROM artifacts WHERE id = ?",
          )
            .bind(artifactId)
            .first<{ cur: number; deleted: string | null; down: string | null }>()
        : null;
    if (target.mode === "update") {
      if (!art || art.deleted) throw notFound();
      // Policy refuses edits once an artifact is taken down; this one passed before the takedown.
      if (art.down) {
        throw new ApiError("forbidden", "This artifact was taken down", { reason: "taken_down" });
      }
    }
    const row = await DB.prepare(
      "SELECT 1 AS one FROM staging_attempts WHERE prefix = ? AND started_at > ?",
    )
      .bind(staged.prefix, cutoff)
      .first();
    if (!row) {
      // The scheduled sweep owns this attempt's objects now (or is about to): nothing was saved.
      throw new ApiError(
        "conflict",
        "This attempt took too long and was cleaned up; nothing was saved",
        {
          reason: "attempt_expired",
          next: opts.ticketId
            ? "Call start_upload again and send the bundle again"
            : "Send the same publish or update again",
        },
      );
    }
    if (target.mode === "publish") {
      if ((await liveArtifactCount(ctx, ownerId)) >= artifactLimit)
        throw artifactLimitError(artifactLimit);
    } else if (art) {
      if (art.cur !== base) {
        if (target.baseVersion !== undefined) throw conflictError(target.baseVersion, art.cur);
        base = art.cur;
        continue;
      }
    }
    const used = await storageUsed(ctx, ownerId);
    if (used + staged.writtenBytes > limit) throw storageError(limit, used, staged.writtenBytes);
    // A race that resolved itself by the time we looked: try again.
  }
  throw new ApiError("conflict", "Too many concurrent updates, try again", {
    next: "Read the artifact again (get_artifact) and resend with base_version",
  });
}
