// "Make a copy" (docs/spec.md "Making a copy"): a version of an artifact the person can view,
// published as v1 of a new artifact they own. The app's menu item is the only way in.
//
// The rule, and why it is safe:
// - People only, signed in (policy.ts mayCopyArtifact): never an agent or a bearer token, and never
//   a viewer confirmed by code, who has no account to own the copy.
// - The source goes through policy.ts as the caller with decideCopySource (view, without an
//   admin's review access), exactly as a copy_files source does: someone who cannot view it gets
//   the same 404 as for a missing id, a taken-down one is 403. The copy holds only what the person
//   could already open and download: the version's files. It is checked once; losing access to
//   the source later changes nothing about the copy.
// - The publish rate is counted first, so refused attempts count too. The new artifact is an
//   ordinary publish: the artifact limit and the storage quota count it, it is private (allowlist, nobody added), and its bytes are written under its
//   own prefix, so nothing loads across artifacts when it is served.
// - Nothing else comes along: no comments, sharing, history, stats, live draft or shared data. A
//   whiteboard's blocks and arrows, which every viewer of the board reads on the page, are its
//   content, so they become the copy's starting board.
// - The copy's files are its own, as the source's were: a file the source had copied from another
//   artifact keeps that copied_from record, the source's own files get none, and v1's note says
//   which artifact and version the copy came from.
import { LIMITS, type PublishResult, versionSourcePath } from "@plinth/shared";
import { ApiError, notFound, unauthorized } from "../lib/errors.ts";
import { decideCopySource, mayCopyArtifact } from "../policy.ts";
import {
  accessFactsFor,
  denialError,
  factsOf,
  findArtifact,
  requireVersion,
  writeVersion,
} from "./artifacts.ts";
import { requireTypeDef } from "./artifactTypes.ts";
import { boardCopySeed, planSeed } from "./board.ts";
import type { Ctx } from "./context.ts";
import {
  enforcePublishRate,
  newArtifactTarget,
  storageError,
  storageUsed,
  unservableLegacy,
} from "./stage.ts";
import { fileKey, parseManifest } from "./storage.ts";
import { storageLimitOf } from "./users.ts";

/** Cut to `max` characters (whole code points), trimmed. */
function cut(text: string, max: number): string {
  return [...text].slice(0, max).join("").trim();
}

/** The copy's title: "Copy of <title>", within the title limit. */
export function copyTitle(title: string): string {
  return cut(`Copy of ${title}`, LIMITS.maxTitleLength);
}

/** v1's note: which artifact and version it was copied from, within the note limit. */
export function copyNote(title: string, version: number): string {
  const tail = `” v${version}`;
  return `Copied from “${cut(title, LIMITS.maxNoteLength - 14 - tail.length)}${tail}`;
}

export async function copyArtifact(
  ctx: Ctx,
  ref: string,
  input: { version?: number },
): Promise<PublishResult> {
  const p = ctx.principal;
  if (!mayCopyArtifact(p)) {
    if (p.kind === "agent") {
      throw new ApiError("forbidden", "Copies are made in the app", {
        reason: "app_only",
        next: "Publish a new artifact, with copy_files for files of this one",
      });
    }
    throw unauthorized("Sign in to make a copy");
  }
  // Counted before the source is decided, as a copy_files source is: refused copies count too.
  await enforcePublishRate(ctx);
  const source = await findArtifact(ctx, ref);
  if (!source) throw notFound();
  const d = decideCopySource(p, factsOf(source), await accessFactsFor(ctx, source));
  if (!d.allow) throw denialError(ctx, d, "view");
  const def = requireTypeDef(source.type);
  const version = await requireVersion(ctx, source, input.version ?? source.currentVersion);
  const manifest = parseManifest(version.manifest);
  const sourcePath = versionSourcePath(def, manifest);
  // As a restore reads it: a version from before manifests listed the source keeps it at its path.
  const sourceEntry = manifest.find((m) => m.path === sourcePath) ?? {
    path: sourcePath,
    size_bytes: 0,
    content_type: def.contentType,
  };

  // The owner's own copy stays in its category; anyone else's has none (a category is the owner's).
  const own = source.ownerId === p.userId;
  const target = await newArtifactTarget(ctx, {
    type: def.id,
    title: copyTitle(source.title),
    ...(own && source.category ? { category: source.category } : {}),
  });
  if (target.mode !== "publish") throw new ApiError("internal", "Not a publish");
  // A whiteboard's starting board, read and checked against the quotas before any R2 write.
  const board = def.id === "whiteboard" ? await boardCopySeed(ctx, source.id) : [];
  const seed = board.length > 0 ? await planSeed(ctx, target.artifactId, p.userId, board) : null;
  // An account already at its quota stages nothing; below it, the stager refuses puts past the
  // room left, so a refused copy never writes more than that (as a bundle upload).
  const limit = await storageLimitOf(ctx, p.userId);
  const used = await storageUsed(ctx, p.userId);
  if (used >= limit) throw storageError(limit, used, version.sizeBytes);

  let result = await writeVersion(
    ctx,
    { ...target, note: copyNote(source.title, version.number) },
    async (stager) => {
      // Like a restore: the stored files as they are, no checks of them again, no warnings.
      stager.scan = false;
      stager.storageRoom = { limit, used };
      stager.capabilitiesOverride = version.capabilities ?? null;
      const src = await ctx.env.FILES.get(fileKey(source.id, version, sourceEntry));
      if (!src) throw new ApiError("internal", `Stored ${def.sourceLabel} is missing`);
      await stager.addSource(new Uint8Array(await src.arrayBuffer()), sourcePath);
      for (const m of manifest) {
        if (m.path === sourcePath || def.reservedPaths.includes(m.path)) continue;
        // A legacy path the content host never served is left out, as a restore leaves it.
        if (unservableLegacy(m)) continue;
        await stager.reserve(m.size_bytes);
        const obj = await ctx.env.FILES.get(fileKey(source.id, version, m));
        if (!obj) throw new ApiError("internal", `Missing stored file ${m.path}`);
        const bytes = new Uint8Array(await obj.arrayBuffer());
        // The copy's files are its own, as the source's were: a file the source had copied from
        // another artifact keeps that record, and the source's own files get none (v1's note says
        // where the copy came from). A ds/<folder>/ holds what it held in the source.
        if (m.copied_from) await stager.addCopy(m.path, bytes, m.content_type, m.copied_from);
        else await stager.addFile(m.path, bytes, { contentType: m.content_type });
      }
      return stager.finish();
    },
    { visibility: "allowlist", passwordHash: null },
  );
  if (seed) result = await seed(result);
  return result;
}
