// "Make a copy" (docs/spec.md "Making a copy"): POST /api/v1/artifacts/:ref/copy publishes a version
// of an artifact the signed-in person can view as v1 of a new private artifact they own. The
// source is decided as a copy_files source is (view, without an admin's review access); only the
// version's files come along, each with where it came from, and a whiteboard's blocks and arrows.
import { env } from "cloudflare:workers";
import { COOKIES, CSRF_HEADER } from "@plinth/shared";
import { describe, expect, it } from "vitest";
import {
  APP,
  agent,
  browserSession,
  call,
  createUser,
  json,
  manifestOf,
  mcpClient,
  publish,
  storedFile,
  tool,
} from "./helpers.ts";

type Json = Record<string, any>;

const LOGO = "<svg xmlns='http://www.w3.org/2000/svg'/>";
const PAGE =
  '<!doctype html><meta name="plinth-capabilities" content="data"><title>Source</title><h1>Hi</h1>';

async function person() {
  const user = await createUser();
  const s = await browserSession(user.id);
  return { user, headers: s.headers };
}

async function copy(headers: Record<string, string>, ref: string, body?: Json) {
  const res = await call(`/api/v1/artifacts/${ref}/copy`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return { res, body: (await json(res)) as Json };
}

async function get(headers: Record<string, string>, ref: string) {
  const res = await call(`/api/v1/artifacts/${ref}`, { headers });
  return { res, body: (await json(res)) as Json };
}

/** An unlisted page with a stylesheet and an image, owned by a new agent's person. */
async function sourcePage(more: Json = {}) {
  const owner = await agent();
  const { res, body } = await publish(owner.auth, {
    title: "Source",
    html: PAGE,
    assets: [
      { path: "css/brand.css", content: "body{color:#123456}" },
      { path: "img/logo.svg", content: LOGO },
    ],
    ...more,
  });
  expect(res.status, JSON.stringify(body)).toBe(201);
  return { owner, src: body as Json };
}

const text = async (id: string, n: number, path: string) =>
  (await storedFile(id, n, path))?.text() ?? null;

describe("Make a copy", () => {
  it("copies the current version into a new private artifact the person owns", async () => {
    const { src } = await sourcePage();
    const me = await person();
    const { res, body } = await copy(me.headers, src.slug);
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.id).not.toBe(src.id);
    expect(body).toMatchObject({ type: "html", version: 1, visibility: "allowlist" });

    const row = await env.DB.prepare(
      "SELECT owner_id, title, category FROM artifacts WHERE id = ?1",
    )
      .bind(body.id)
      .first<Json>();
    expect(row).toMatchObject({ owner_id: me.user.id, title: "Copy of Source", category: null });
    expect(await text(body.id, 1, "index.html")).toBe(PAGE);
    expect(await text(body.id, 1, "css/brand.css")).toBe("body{color:#123456}");
    expect(await text(body.id, 1, "img/logo.svg")).toBe(LOGO);

    // The copy's files are its own, as the source's were; v1's note says where it came from.
    const m = await manifestOf(body.id, 1);
    expect(m.find((e) => e.path === "img/logo.svg")).toMatchObject({
      content_type: "image/svg+xml",
    });
    expect(m.every((e) => e.copied_from === undefined)).toBe(true);
    const v = await env.DB.prepare(
      "SELECT note, capabilities, created_by_user FROM versions WHERE artifact_id = ?1",
    )
      .bind(body.id)
      .first<Json>();
    expect(v?.note).toBe("Copied from “Source” v1");
    expect(v?.created_by_user).toBe(me.user.id);
    expect(JSON.parse(String(v?.capabilities))).toMatchObject({ data: true });

    // The copy is the person's own: they manage it, and the source is untouched.
    const mine = await get(me.headers, body.id);
    expect(mine.body.role ?? mine.body.access?.role).toBe("owner");
    const again = await env.DB.prepare("SELECT current_version FROM artifacts WHERE id = ?1")
      .bind(src.id)
      .first<Json>();
    expect(again?.current_version).toBe(1);
  });

  it("keeps the bytes after the source is deleted", async () => {
    const { owner, src } = await sourcePage();
    const me = await person();
    const { body } = await copy(me.headers, src.id);
    const del = await call(`/api/v1/artifacts/${src.id}`, {
      method: "DELETE",
      headers: owner.auth,
    });
    expect(del.status).toBe(204);
    expect(await text(body.id, 1, "img/logo.svg")).toBe(LOGO);
  });

  it("brings no comments, shared data or sharing along", async () => {
    const { owner, src } = await sourcePage();
    const ownerBrowser = await browserSession(owner.user.id);
    const c = await call(`/api/v1/artifacts/${src.id}/comments`, {
      method: "POST",
      headers: { ...ownerBrowser.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Looks good" }),
    });
    expect(c.status).toBe(201);
    const client = await mcpClient(owner.token);
    const w = await tool(client, "write_artifact_data", {
      id: src.id,
      ops: [{ op: "set", collection: "votes", doc_id: "a", data: { n: 1 }, if_rev: 0 }],
    });
    expect(w.isError, w.text).toBeFalsy();

    const me = await person();
    const { body } = await copy(me.headers, src.id);
    const counts = await env.DB.prepare(
      `SELECT (SELECT count(*) FROM comments WHERE artifact_id = ?1) AS comments,
              (SELECT count(*) FROM artifact_docs WHERE artifact_id = ?1) AS docs,
              (SELECT count(*) FROM access_grants WHERE artifact_id = ?1) AS grants`,
    )
      .bind(body.id)
      .first<Json>();
    expect(counts).toEqual({ comments: 0, docs: 0, grants: 0 });
  });

  it("copies the version asked for", async () => {
    const { owner, src } = await sourcePage();
    const v2 = await call(`/api/v1/artifacts/${src.id}`, {
      method: "PUT",
      headers: { ...owner.auth, "Content-Type": "application/json" },
      body: JSON.stringify({ html: "<!doctype html><title>New</title>", assets: [] }),
    });
    expect(v2.status).toBe(200);
    const me = await person();
    const old = await copy(me.headers, src.id, { version: 1 });
    expect(old.res.status, JSON.stringify(old.body)).toBe(201);
    expect(await text(old.body.id, 1, "index.html")).toBe(PAGE);
    const current = await copy(me.headers, src.id);
    expect(await text(current.body.id, 1, "index.html")).toBe("<!doctype html><title>New</title>");
    expect(await text(current.body.id, 1, "img/logo.svg")).toBeNull();
    const none = await copy(me.headers, src.id, { version: 9 });
    expect(none.res.status).toBe(404);
  });

  it("keeps the owner's own copy in its category, and gives nobody else's one", async () => {
    const { owner, src } = await sourcePage({ category: "Website" });
    const ownerBrowser = await browserSession(owner.user.id);
    const own = await copy(ownerBrowser.headers, src.id);
    expect(own.res.status, JSON.stringify(own.body)).toBe(201);
    const row = await env.DB.prepare("SELECT category FROM artifacts WHERE id = ?1")
      .bind(own.body.id)
      .first<Json>();
    expect(row?.category).toBe("Website");
    const me = await person();
    const theirs = await copy(me.headers, src.id);
    const other = await env.DB.prepare("SELECT category FROM artifacts WHERE id = ?1")
      .bind(theirs.body.id)
      .first<Json>();
    expect(other?.category).toBeNull();
  });

  it("keeps a file the source copied from another artifact, beside the source's own files in its folder", async () => {
    const owner = await agent();
    const { body: lib } = await publish(owner.auth, {
      title: "Library",
      assets: [{ path: "a.css", content: "a{}" }],
    });
    const { res: r0, body: src } = await publish(owner.auth, {
      title: "Mixed",
      assets: [{ path: "ds/brand/own.css", content: "own{}" }],
      copy_files: [{ artifact: lib.id, path: "a.css", to: "ds/brand/a.css" }],
    });
    expect(r0.status, JSON.stringify(src)).toBe(201);
    const me = await person();
    const { res, body } = await copy(me.headers, src.id);
    expect(res.status, JSON.stringify(body)).toBe(201);
    const m = await manifestOf(body.id, 1);
    expect(m.find((e) => e.path === "ds/brand/a.css")?.copied_from).toMatchObject({
      artifact: lib.id,
      path: "a.css",
    });
    expect(m.find((e) => e.path === "ds/brand/own.css")?.copied_from).toBeUndefined();
    expect(await text(body.id, 1, "ds/brand/own.css")).toBe("own{}");
  });

  it("copies a doc's Markdown", async () => {
    const owner = await agent();
    const { body: src } = await publish(owner.auth, {
      html: undefined,
      type: "doc",
      title: "Plan",
      content: "# Plan\n\nShip it.",
    });
    const me = await person();
    const { res, body } = await copy(me.headers, src.id);
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.type).toBe("doc");
    expect(await text(body.id, 1, "content.md")).toBe("# Plan\n\nShip it.");
  });

  it("copies a whiteboard's blocks and arrows as the copy's starting board, written by the person", async () => {
    const owner = await agent();
    const board = {
      v: 1,
      blocks: [
        { id: "goal", kind: "note", x: 0, y: 0, w: 200, h: 140, text: "Ship v2" },
        { id: "risk", kind: "rect", x: 320, y: 0, w: 200, h: 100, text: "Risks" },
      ],
      arrows: [{ id: "a1", from: "goal", to: "risk" }],
    };
    const { res: r0, body: src } = await publish(owner.auth, {
      html: undefined,
      type: "whiteboard",
      title: "Board",
      content: JSON.stringify(board),
    });
    expect(r0.status, JSON.stringify(src)).toBe(201);
    const me = await person();
    const { res, body } = await copy(me.headers, src.id);
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.board).toEqual({ blocks: 2, arrows: 1 });
    const { results } = await env.DB.prepare(
      "SELECT collection, doc_id, data, created_by_email FROM artifact_docs WHERE artifact_id = ?1 ORDER BY doc_id",
    )
      .bind(body.id)
      .all<Json>();
    expect(results.map((r) => [r.collection, r.doc_id])).toEqual([
      ["arrows", "a1"],
      ["blocks", "goal"],
      ["blocks", "risk"],
    ]);
    expect(results.every((r) => r.created_by_email === me.user.email)).toBe(true);
    expect(JSON.parse(String(results[1]?.data))).toMatchObject({ text: "Ship v2" });
  });
});

describe("Make a copy: whiteboards", () => {
  async function board(content: unknown) {
    const owner = await agent();
    const { res, body } = await publish(owner.auth, {
      html: undefined,
      type: "whiteboard",
      title: "Board",
      content: JSON.stringify(content),
    });
    expect(res.status, JSON.stringify(body)).toBe(201);
    return body as Json;
  }

  it("copies an empty board with no warning", async () => {
    const src = await board({ v: 1 });
    const me = await person();
    const { res, body } = await copy(me.headers, src.id);
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.warnings).toEqual([]);
    expect(body.board).toBeUndefined();
  });

  it("copies a board too big for one bound value, whole", async () => {
    const src = await board({ v: 1 });
    // About 1.4 MB of blocks: more than one seed chunk, within the board's 2 MB.
    const n = 1100;
    const text = "x".repeat(1200);
    const now = new Date().toISOString();
    const stmts = [];
    for (let i = 0; i < n; i++) {
      const data = JSON.stringify({ kind: "note", x: i, y: 0, w: 200, h: 140, text });
      stmts.push(
        env.DB.prepare(
          `INSERT INTO artifact_docs (artifact_id, collection, doc_id, data, size_bytes, rev,
             created_by_email, created_by_role, created_via, created_by_label, created_at,
             updated_by_email, updated_by_role, updated_via, updated_by_label, updated_at)
           VALUES (?1, 'blocks', ?2, ?3, ?4, 1, 'o@example.com', 'owner', 'app', NULL, ?5,
             'o@example.com', 'owner', 'app', NULL, ?5)`,
        ).bind(src.id, `b${i}`, data, data.length + 8, now),
      );
    }
    await env.DB.batch(stmts);
    const me = await person();
    const { res, body } = await copy(me.headers, src.id);
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.warnings).toEqual([]);
    expect(body.board).toEqual({ blocks: n, arrows: 0 });
    const c = await env.DB.prepare(
      "SELECT count(*) AS n, count(DISTINCT rev) AS revs FROM artifact_docs WHERE artifact_id = ?1",
    )
      .bind(body.id)
      .first<Json>();
    expect(c).toEqual({ n, revs: n });
  });
});

describe("Make a copy: who may", () => {
  it("is 404 for an artifact the person cannot view, as for a missing one", async () => {
    const { src } = await sourcePage({ visibility: "allowlist" });
    const me = await person();
    const r = await copy(me.headers, src.id);
    expect(r.res.status).toBe(404);
    expect((await copy(me.headers, "nosuchartifact")).res.status).toBe(404);
  });

  it("works for a person the artifact is shared with", async () => {
    const { owner, src } = await sourcePage({ visibility: "allowlist" });
    const me = await person();
    const ownerBrowser = await browserSession(owner.user.id);
    const g = await call(`/api/v1/artifacts/${src.id}/sharing`, {
      method: "PUT",
      headers: { ...ownerBrowser.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ grants: [{ email: me.user.email, role: "viewer" }] }),
    });
    expect(g.status, await g.clone().text()).toBeLessThan(300);
    const r = await copy(me.headers, src.id);
    expect(r.res.status, JSON.stringify(r.body)).toBe(201);
  });

  it("needs the password for a password-protected artifact", async () => {
    const { src } = await sourcePage({ visibility: "password", password: "hunter22" });
    const me = await person();
    const r = await copy(me.headers, src.id);
    expect(r.res.status).toBe(403);
    expect(r.body.error.details.reason).toBe("password_required");
  });

  it("is refused for a taken-down artifact", async () => {
    const { src } = await sourcePage();
    await env.DB.prepare("UPDATE artifacts SET taken_down_at = ?2 WHERE id = ?1")
      .bind(src.id, new Date().toISOString())
      .run();
    const me = await person();
    const r = await copy(me.headers, src.id);
    expect(r.res.status).toBe(403);
    expect(r.body.error.details.reason).toBe("taken_down");
  });

  it("is for people in the app: agents get app_only, nobody signed in gets 401", async () => {
    const { src } = await sourcePage();
    const a = await agent();
    const r = await copy(a.auth, src.id);
    expect(r.res.status).toBe(403);
    expect(r.body.error.details.reason).toBe("app_only");
    const anon = await call(`/api/v1/artifacts/${src.id}/copy`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: APP,
        Cookie: `${COOKIES.csrf}=csrf-anon-0123456789`,
        [CSRF_HEADER]: "csrf-anon-0123456789",
      },
      body: "{}",
    });
    expect(anon.status, await anon.clone().text()).toBe(401);
  });

  it("counts toward the artifact limit", async () => {
    const { src } = await sourcePage();
    const me = await person();
    await env.DB.prepare("UPDATE users SET artifact_limit = 1 WHERE id = ?1")
      .bind(me.user.id)
      .run();
    const first = await copy(me.headers, src.id);
    expect(first.res.status).toBe(201);
    const second = await copy(me.headers, src.id);
    expect(second.res.status).toBe(403);
    expect(second.body.error.code).toBe("quota_exceeded");
  });

  it("refuses unknown fields", async () => {
    const { src } = await sourcePage();
    const me = await person();
    const r = await copy(me.headers, src.id, { title: "Mine" });
    expect(r.res.status).toBe(400);
  });
});
