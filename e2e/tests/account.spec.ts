// Accounts and dashboard: sign-in (code and magic link), the dashboard, connections and tokens,
// the OAuth consent screen, and per-artifact settings. Runs in the light, dark and mobile projects.
import { createHash, randomBytes } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import {
  APP_ORIGIN,
  apiGet,
  apiPut,
  newApiContext,
  publishArtifact,
  uniqueEmail,
} from "../support/api.ts";
import { signIn } from "../support/auth.ts";
import { seedSession as seedContextSession } from "../support/db.ts";
import { latestCode, latestLink } from "../support/mail.ts";
import { mcpClient, tool } from "../support/mcp.ts";
import { seedToken } from "../support/tokens.ts";

/** On phones the sidebar is a slide-over: open it before using its links or the account menu. */
async function openNav(page: Page): Promise<void> {
  if (test.info().project.name !== "mobile") return;
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeVisible();
}

const HTML = (h: string) => `<!doctype html><html><body><h1>${h}</h1></body></html>`;
const b64url = (b: Buffer) => b.toString("base64url");

function pkce() {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

/** Register a public OAuth client with a loopback redirect URI, the way MCP clients do. */
async function registerClient(page: Page, name: string, redirectUri: string): Promise<string> {
  const res = await page.request.post("/oauth/register", {
    data: {
      client_name: name,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeUrl(clientId: string, redirectUri: string, challenge: string, state: string) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    scope: "artifacts:read artifacts:write mentions",
    resource: `${APP_ORIGIN}/mcp`,
  });
  return `/oauth/authorize?${q}`;
}

/** A loopback port nobody listens on; the browser never reaches it because page.route answers. */
const loopbackRedirect = () =>
  `http://127.0.0.1:${40000 + Math.floor(Math.random() * 9000)}/callback`;

test.describe("sign-in", () => {
  test("signed-out pages send you to sign in and back", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/login\?next=%2Fdashboard$/);
    await expect(page).toHaveTitle("Sign in · Plinth");

    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByText("Works with Claude, Codex and any MCP client.")).toBeVisible();
    await page.getByRole("link", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/login$/);
  });

  test("code sign-in: wrong code, resend, then success, home redirects", async ({ page }) => {
    const email = uniqueEmail("code");
    const since = new Date(Date.now() - 1000).toISOString();
    await page.goto("/login?next=%2Fconnections");
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Send sign-in link" }).click();
    await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
    await expect(page.getByText(email)).toBeVisible();
    const first = await latestCode(page.request, email, { since });

    const wrong = first === "000000" ? "111111" : "000000";
    await page.getByLabel("Six-digit code").fill(wrong);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText(/wrong or has expired/)).toBeVisible();

    const resendAt = new Date(Date.now() - 500).toISOString();
    await page.getByRole("button", { name: "Send a new code" }).click();
    await expect(page.getByText("A new code is on its way.", { exact: false })).toBeVisible();
    const second = await latestCode(page.request, email, { since: resendAt });
    await page.getByLabel("Six-digit code").fill(second);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/connections$/);

    await page.goto("/");
    await expect(page).toHaveURL(/\/dashboard$/);
    await page.goto("/login");
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  test("magic link is not used on load, only on the button", async ({ page }) => {
    const email = uniqueEmail("magic");
    const since = new Date(Date.now() - 1000).toISOString();
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Send sign-in link" }).click();
    await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
    const link = await latestLink(page.request, email, { since });
    expect(link).toContain("/login/magic#token=");

    await page.goto(link);
    await expect(page.getByRole("heading", { name: "Finish signing in" })).toBeVisible();
    // Opening the link did not sign anyone in.
    expect((await apiGet(page.request, "/me")).status).toBe(401);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
    expect((await apiGet(page.request, "/me")).body.email).toBe(email);

    // The link works once.
    await page.goto(link);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "expired or was already used" }),
    ).toBeVisible();
  });

  test("sign out from the account menu", async ({ page }) => {
    const email = uniqueEmail("signout");
    await seedContextSession(page.context(), email);
    await page.goto("/dashboard");
    await openNav(page);
    await page.getByRole("button", { name: `Account: ${email}` }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await apiGet(page.request, "/me")).status).toBe(401);
  });
});

test("dashboard, tokens, MCP publishing, search, settings and revocation", async ({ page }) => {
  test.setTimeout(120_000);
  const email = uniqueEmail("acct");
  await signIn(page, email);
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page).toHaveTitle("Artifacts · Plinth");

  // Empty state: how to connect an agent, with the MCP URL.
  await expect(page.getByRole("heading", { name: "Nothing on display yet" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "MCP server URL" })).toHaveValue(
    `${APP_ORIGIN}/mcp`,
  );
  await expect(page.getByText("0 of 100 artifacts")).toBeVisible();

  // Create a token in the UI; it is shown once.
  // "Connect an agent" lands on the open Connect panel; tokens are under Advanced.
  await page.getByRole("main").getByRole("link", { name: "Connect an agent" }).click();
  await expect(page).toHaveURL(/\/connections\?connect=1$/);
  await expect(page.getByRole("heading", { name: "Connect an agent" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "MCP server URL" })).toHaveValue(
    `${APP_ORIGIN}/mcp`,
  );
  await page.getByRole("tab", { name: "Codex" }).click();
  await expect(page.getByText(`codex mcp add plinth --url ${APP_ORIGIN}/mcp`)).toBeVisible();
  await expect(page.getByRole("button", { name: "New token" })).toBeHidden();
  await page.getByText("Advanced: personal access tokens for scripts and CI").click();
  await page.getByRole("button", { name: "New token" }).click();
  const create = page.getByRole("dialog", { name: "New token" });
  await create.getByLabel("Name").fill("E2E Codex");
  await create.getByLabel("Client").selectOption("codex");
  await create.getByRole("button", { name: "Create token" }).click();
  const reveal = page.getByRole("dialog", { name: "Copy your new token" });
  const token = await reveal.getByRole("textbox", { name: "Token" }).inputValue();
  expect(token).toMatch(/^plinth_pat_/);
  await expect(reveal.getByText(/^Shown only once\. Keep it in your agent/)).toBeVisible();
  await reveal.getByRole("button", { name: "Done" }).click();
  await expect(reveal).toHaveCount(0);
  expect(await page.content()).not.toContain(token);
  const item = page.getByRole("listitem").filter({ hasText: "E2E Codex" });
  await expect(item).toContainText("Token");
  await expect(item).toContainText("Codex");
  await expect(item).toContainText("Never used");

  // Publish two artifacts with the official MCP client and that token.
  const client = await mcpClient(token);
  let first: { id: string; slug: string };
  try {
    const a = await tool<{ id: string; slug: string }>(client, "publish_artifact", {
      title: "Quarterly revenue",
      html: HTML("Revenue"),
    });
    const b = await tool(client, "publish_artifact", {
      title: "Team offsite plan",
      html: HTML("Offsite"),
    });
    expect(a.isError).toBe(false);
    expect(b.isError).toBe(false);
    first = a.data;
  } finally {
    await client.close();
  }
  await page.reload();
  await expect(page.getByRole("listitem").filter({ hasText: "E2E Codex" })).toContainText(
    "Last used",
  );

  // The dashboard lists them, with quota; search filters and is kept in the URL.
  await openNav(page);
  await page.getByRole("link", { name: "Artifacts", exact: true }).click();
  await expect(page.getByRole("link", { name: "Quarterly revenue" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Team offsite plan" })).toBeVisible();
  await expect(page.getByText("2 of 100 artifacts")).toBeVisible();
  const row = page.getByRole("listitem").filter({ hasText: "Quarterly revenue" });
  await expect(row).toContainText("v1");
  // List columns: access ("Link" for unlisted), version, owner, updated.
  // Published over MCP without a visibility: private by default.
  await expect(row).toContainText("Private");
  await expect(row).toContainText("You");
  await expect(row.locator('[title="1 version"]')).toHaveText(/v1/);

  await page.getByLabel("Search artifacts").fill("offsite");
  await expect(page).toHaveURL(/\/dashboard\?q=offsite$/);
  await expect(page.getByRole("link", { name: "Quarterly revenue" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Team offsite plan" })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Search artifacts")).toHaveValue("offsite");
  await expect(page.getByRole("link", { name: "Quarterly revenue" })).toHaveCount(0);
  await page.getByLabel("Search artifacts").fill("nothing like this");
  await expect(page.getByRole("heading", { name: /Nothing matches/ })).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(page.getByRole("link", { name: "Quarterly revenue" })).toBeVisible();
  await expect(page).toHaveURL(/\/dashboard$/);

  // Settings from the row's actions menu.
  await page.getByRole("button", { name: "Actions for Quarterly revenue" }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await expect(page).toHaveURL(new RegExp(`/a/${first.slug}/settings$`));
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Quarterly revenue");
  await expect(page.getByLabel("Link", { exact: true })).toHaveValue(
    `${APP_ORIGIN}/a/${first.slug}`,
  );
  await expect(page.getByRole("radio", { name: /^Public/ })).toBeDisabled();
  await expect(page.getByText("Not available on this instance.")).toBeVisible();

  const sharing = async () =>
    (await apiGet(page.request, `/artifacts/${first.id}/sharing`)).body as {
      visibility: string;
      has_password: boolean;
      grants: { email: string; role: string }[];
    };

  // Password: a short one is refused in the page, then saved.
  await page.getByRole("radio", { name: /^Password/ }).check();
  await page.getByRole("button", { name: "Save access" }).click();
  await expect(page.getByText("Set a password.")).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill("abc");
  await page.getByRole("button", { name: "Save access" }).click();
  await expect(page.getByText("Use at least 6 characters.")).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill("correct horse");
  await page.getByRole("button", { name: "Save access" }).click();
  await expect(page.getByLabel("New password")).toBeVisible();
  expect(await sharing()).toMatchObject({ visibility: "password", has_password: true });
  await expect(
    page.getByText("Current viewers need to open the link again.", { exact: false }),
  ).toBeVisible();

  // Allowlist ("Private"), then a commenter.
  await page.getByRole("radio", { name: /^Private/ }).check();
  await expect(page.getByText("Only you can open it for now.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Save access" }).click();
  await expect.poll(async () => (await sharing()).visibility).toBe("allowlist");

  const collaborator = uniqueEmail("commenter");
  await page.getByRole("textbox", { name: "Email address" }).fill(collaborator.toUpperCase());
  await page.getByLabel("Role", { exact: true }).selectOption("commenter");
  await page.getByRole("button", { name: "Add person" }).click();
  await expect(page.getByLabel(`Role for ${collaborator}`)).toHaveValue("commenter");
  expect((await sharing()).grants).toEqual([
    expect.objectContaining({ email: collaborator, role: "commenter" }),
  ]);
  // Adding the same person again is refused in the page.
  await page.getByRole("textbox", { name: "Email address" }).fill(collaborator);
  await page.getByRole("button", { name: "Add person" }).click();
  await expect(page.getByText("is already on the list", { exact: false })).toBeVisible();
  await page.getByRole("textbox", { name: "Email address" }).fill("");
  // Role change.
  await page.getByLabel(`Role for ${collaborator}`).selectOption("editor");
  await expect.poll(async () => (await sharing()).grants[0]?.role).toBe("editor");
  await page.getByLabel(`Role for ${collaborator}`).selectOption("commenter");
  await expect.poll(async () => (await sharing()).grants[0]?.role).toBe("commenter");

  // Rename.
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Quarterly revenue, final");
  await page.getByRole("button", { name: "Save title" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Quarterly revenue, final");
  await expect(page).toHaveTitle("Settings · Quarterly revenue, final · Plinth");

  // Delete: the confirm button waits for the exact title.
  await page.getByRole("button", { name: "Delete artifact" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByRole("button", { name: "Delete artifact" })).toBeDisabled();
  if (test.info().project.name === "mobile") {
    await expect
      .poll(() => confirm.evaluate((el) => el.getBoundingClientRect().bottom))
      .toBe(page.viewportSize()?.height);
    const widths = await confirm
      .locator(".pl-dialog__footer button")
      .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().width));
    expect(widths).toHaveLength(2);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(1);
  }
  await confirm.getByLabel("Type the title to confirm").fill("Quarterly revenue");
  await expect(confirm.getByRole("button", { name: "Delete artifact" })).toBeDisabled();
  await confirm.getByLabel("Type the title to confirm").fill("Quarterly revenue, final");
  await confirm.getByRole("button", { name: "Delete artifact" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("link", { name: "Team offsite plan" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Quarterly revenue/ })).toHaveCount(0);
  await expect(page.getByText("1 of 100 artifacts")).toBeVisible();
  expect((await apiGet(page.request, `/artifacts/${first.id}`)).status).toBe(404);

  // Rename and revoke the token; the MCP client is refused afterwards.
  await openNav(page);
  await page.getByRole("link", { name: "Connections", exact: true }).click();
  await page.getByRole("button", { name: "Rename E2E Codex" }).click();
  const rename = page.getByRole("dialog", { name: "Rename connection" });
  await rename.getByLabel("Name").fill("Laptop Codex");
  await rename.getByRole("button", { name: "Save name" }).click();
  await expect(page.getByRole("heading", { name: "Laptop Codex" })).toBeVisible();

  await page.getByRole("button", { name: "Revoke Laptop Codex" }).click();
  const revoke = page.getByRole("alertdialog", { name: /Revoke/ });
  await revoke.getByRole("button", { name: "Revoke connection" }).click();
  await expect(page.getByRole("heading", { name: /^Revoked/ })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "Laptop Codex" })).toContainText(
    "Revoked",
  );
  await expect(page.getByRole("button", { name: "Revoke Laptop Codex" })).toHaveCount(0);

  await expect(mcpClient(token)).rejects.toThrow();
  expect((await apiGet(page.request, "/me", { token })).status).toBe(401);
});

test("settings are for the owner only", async ({ page }) => {
  const owner = uniqueEmail("owner");
  const ownerApi = await newApiContext();
  try {
    const { token } = await seedToken(owner, { label: "Owner token" });
    const art = await publishArtifact(ownerApi, token, {
      title: "Shared plan",
      html: HTML("Shared"),
    });
    const commenter = uniqueEmail("collab");
    const put = await apiPut(
      ownerApi,
      `/artifacts/${art.id}/sharing`,
      { grants: [{ email: commenter, role: "commenter" }] },
      { token },
    );
    expect(put.status).toBe(200);

    // The commenter finds it under the Shared filter, without owner actions or settings.
    await seedContextSession(page.context(), commenter);
    await page.goto("/dashboard");
    await page.getByRole("radio", { name: "Shared" }).check();
    await expect(page.getByRole("listitem").filter({ hasText: "Shared plan" })).toBeVisible();
    const row = page.getByRole("listitem").filter({ hasText: "Shared plan" });
    await expect(row).toContainText("Commenter");
    await expect(row).toContainText(`Shared by ${owner}`);
    await row.getByRole("button", { name: "Actions for Shared plan" }).click();
    await expect(page.getByRole("menuitem", { name: "History" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Settings" })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: "Edit" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await page.goto(`/a/${art.slug}/settings`);
    await expect(
      page.getByRole("heading", { name: "Only the owner can change settings" }),
    ).toBeVisible();
    await page.goto("/a/no-such-artifact-0000000000/settings");
    await expect(page.getByRole("heading", { name: "Artifact not found" })).toBeVisible();
  } finally {
    await ownerApi.dispose();
  }
});

test("a card's open actions menu covers the cards below it and stays on screen", async ({
  page,
}) => {
  const owner = uniqueEmail("cards");
  const api = await newApiContext();
  try {
    const { token } = await seedToken(owner, { label: "Cards token" });
    for (let i = 1; i <= 8; i++) {
      await publishArtifact(api, token, { title: `Card ${i}`, html: HTML(`Card ${i}`) });
    }
  } finally {
    await api.dispose();
  }
  await seedContextSession(page.context(), owner);
  await page.goto("/dashboard");
  await page.getByRole("button", { name: "Grid view" }).click();
  const cards = page.locator(".pl-dash__card");
  await expect(cards).toHaveCount(8);
  await cards
    .first()
    .getByRole("button", { name: /^Actions for / })
    .click();
  const list = page.getByRole("menu");
  await expect(list).toBeVisible();
  const box = await list.boundingBox();
  if (!box) throw new Error("menu has no box");
  // On a phone the left column's menu stays on screen instead of running past its edge.
  const width = page.viewportSize()?.width ?? 0;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  // Every other card the open list lies over is painted under it (where they overlap).
  let covered = 0;
  for (const card of (await cards.all()).slice(1)) {
    const b = await card.boundingBox();
    if (!b) continue;
    const left = Math.max(b.x, box.x);
    const right = Math.min(b.x + b.width, box.x + box.width);
    const top = Math.max(b.y, box.y);
    const bottom = Math.min(b.y + b.height, box.y + box.height);
    if (right - left < 4 || bottom - top < 4) continue;
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    covered++;
    const onTop = await page.evaluate(
      ([px, py]) =>
        !!document.elementFromPoint(px as number, py as number)?.closest(".pl-menu__list"),
      [x, y],
    );
    expect(onTop).toBe(true);
  }
  expect(covered).toBeGreaterThan(0);
});

test("categories: agents file artifacts, the owner filters, moves and renames, collaborators see none", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const owner = uniqueEmail("cat-owner");
  const collaborator = uniqueEmail("cat-collab");
  const { token } = await seedToken(owner, { label: "Owner agent" });
  const { token: collabToken } = await seedToken(collaborator, { label: "Collaborator agent" });

  // An agent publishes over MCP. "Acme Site" snaps onto the owner's existing "acme-site".
  const client = await mcpClient(token);
  let home: { id: string; slug: string; category?: string };
  let blog: { id: string; slug: string; category?: string };
  try {
    const a = await tool<{ id: string; slug: string; category?: string }>(
      client,
      "publish_artifact",
      { title: "Site home", html: HTML("Home"), category: "acme-site" },
    );
    expect(a.isError).toBe(false);
    expect(a.data.category).toBe("acme-site");
    home = a.data;
    const b = await tool<{ category?: string }>(client, "publish_artifact", {
      title: "Site pricing",
      html: HTML("Pricing"),
      category: "Acme Site",
    });
    expect(b.isError).toBe(false);
    expect(b.data.category).toBe("acme-site");
    const c = await tool<{ id: string; slug: string; category?: string }>(
      client,
      "publish_artifact",
      { title: "Blog draft", html: HTML("Blog"), category: "Other blog" },
    );
    expect(c.isError).toBe(false);
    blog = c.data;
    const d = await tool(client, "publish_artifact", {
      title: "Blog archive",
      html: HTML("Archive"),
      category: "other blog",
    });
    expect(d.isError).toBe(false);
    const e = await tool(client, "publish_artifact", { title: "Loose notes", html: HTML("Notes") });
    expect(e.isError).toBe(false);

    const list = await tool<{ items: unknown[]; categories: { name: string; count: number }[] }>(
      client,
      "list_artifacts",
      {},
    );
    // Most-used first, then by name; each project once, under the spelling first used.
    expect(list.data.categories).toEqual([
      { name: "Other blog", count: 2 },
      { name: "acme-site", count: 2 },
    ]);
  } finally {
    await client.close();
  }

  // The collaborator has a category of their own, and edits "Site home".
  const collabApi = await newApiContext();
  try {
    await publishArtifact(collabApi, collabToken, {
      title: "Collaborator page",
      category: "Their own work",
    });
    const put = await apiPut(
      collabApi,
      `/artifacts/${home.id}/sharing`,
      { grants: [{ email: collaborator, role: "editor" }] },
      { token },
    );
    expect(put.status).toBe(200);
  } finally {
    await collabApi.dispose();
  }

  // The dashboard has one "acme-site" category with both pages; filtering keeps ?category=.
  await seedContextSession(page.context(), owner);
  await page.goto("/dashboard");
  await expect(page.getByRole("link", { name: "Loose notes" })).toBeVisible();
  const homeRow = page.getByRole("listitem").filter({ hasText: "Site home" });
  await expect(homeRow).toContainText("acme-site");
  await expect(page.getByRole("listitem").filter({ hasText: "Loose notes" })).not.toContainText(
    "Category:",
  );
  await page.getByRole("button", { name: "Category: All" }).click();
  await expect(page.getByRole("menuitemradio", { name: /^acme-site/ })).toHaveCount(1);
  await expect(page.getByRole("menuitemradio", { name: "Acme Site (2)" })).toHaveCount(0);
  await page.getByRole("menuitemradio", { name: "acme-site (2)" }).click();
  await expect(page).toHaveURL(/\/dashboard\?category=acme-site$/);
  await expect(page.getByRole("link", { name: "Site home" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Site pricing" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Blog draft" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Loose notes" })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Category: acme-site" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Site pricing" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Blog draft" })).toHaveCount(0);

  // "No category" keeps the owner's artifacts that have none.
  await page.getByRole("button", { name: "Category: acme-site" }).click();
  await page.getByRole("menuitemradio", { name: "No category" }).click();
  await expect(page).toHaveURL(/\/dashboard\?category=$/);
  await expect(page.getByRole("link", { name: "Loose notes" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Site home" })).toHaveCount(0);
  await page.getByRole("button", { name: "Category: No category" }).click();
  await page.getByRole("menuitemradio", { name: "All categories" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  // Move "Blog draft" into acme-site from Settings; "ACME_site" is filed under the existing name.
  await page.getByRole("button", { name: "Actions for Blog draft" }).click();
  await page.getByRole("menuitem", { name: "Move to category…" }).click();
  await expect(page).toHaveURL(new RegExp(`/a/${blog.slug}/settings#settings-category$`));
  const field = page.getByRole("combobox", { name: "Category", exact: true });
  await expect(field).toHaveValue("Other blog");
  // The shortcut lands in the field, with its heading clear of the sticky top bar.
  await expect(field).toBeFocused();
  const heading = await page.getByRole("heading", { name: "Category", exact: true }).boundingBox();
  const bar = await page.locator(".pl-topbar").first().boundingBox();
  expect(heading && bar && heading.y >= bar.y + bar.height).toBe(true);
  await field.fill("ACME_site");
  await expect(page.getByText("Will be filed under “acme-site”.")).toBeVisible();
  await page.getByRole("button", { name: "Save category" }).click();
  await expect(page.getByRole("status").getByText("Category saved")).toBeVisible();
  await expect(field).toHaveValue("acme-site");
  await expect
    .poll(async () => (await apiGet(page.request, `/artifacts/${blog.id}`)).body.category)
    .toBe("acme-site");

  // Rename acme-site from the dashboard: a name that matches another category offers Merge.
  await page.goto("/dashboard?category=acme-site");
  await expect(page.getByRole("link", { name: "Blog draft" })).toBeVisible();
  await page.getByRole("button", { name: "Rename category" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename category" });
  const newName = dialog.getByRole("combobox", { name: "New name" });
  await expect(newName).toHaveValue("acme-site");
  await expect(dialog.getByRole("button", { name: "Rename" })).toBeDisabled();
  expect((await apiGet(page.request, "/categories")).body.items).toEqual([
    { name: "acme-site", count: 3 },
    { name: "Other blog", count: 1 },
  ]);
  await newName.fill("other-blog");
  await expect(
    dialog.getByText("Other blog already has 1 artifact. These 3 will join it."),
  ).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Merge" })).toBeEnabled();
  // Not this time: a plain rename instead.
  await newName.fill("Acme Corp");
  await expect(dialog.getByRole("button", { name: "Merge" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Rename" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("status").getByText("Category renamed")).toBeVisible();
  await expect(page).toHaveURL(/\/dashboard\?category=Acme%20Corp$/);
  await expect(page.getByRole("button", { name: "Rename category" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Category: Acme Corp" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Site home" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Blog draft" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "Site pricing" })).toContainText(
    "Acme Corp",
  );
  await expect(page.getByRole("link", { name: "Blog archive" })).toHaveCount(0);
  expect((await apiGet(page.request, "/categories")).body.items).toEqual([
    { name: "Acme Corp", count: 3 },
    { name: "Other blog", count: 1 },
  ]);

  // The collaborator: their own category on All, no category menu under Shared, and no badge or
  // owner's name on the shared row.
  const other = await browser.newContext();
  try {
    const cpage = await other.newPage();
    await seedContextSession(other, collaborator);
    await cpage.goto("/dashboard");
    await expect(cpage.getByRole("link", { name: "Site home" })).toBeVisible();
    await expect(cpage.getByRole("button", { name: "Category: All" })).toBeVisible();
    await cpage.getByRole("button", { name: "Category: All" }).click();
    await expect(cpage.getByRole("menuitemradio", { name: "Their own work (1)" })).toBeVisible();
    await expect(cpage.getByRole("menuitemradio", { name: /Acme/ })).toHaveCount(0);
    await cpage.keyboard.press("Escape");
    await cpage.getByRole("radio", { name: "Shared" }).check();
    const shared = cpage.getByRole("listitem").filter({ hasText: "Site home" });
    await expect(shared).toBeVisible();
    await expect(shared).toContainText("Editor");
    await expect(shared).not.toContainText("Acme Corp");
    await expect(shared).not.toContainText("Category:");
    await expect(cpage.getByRole("button", { name: /^Category:/ })).toHaveCount(0);
    await expect(cpage.getByText("Acme Corp")).toHaveCount(0);
    const seen = await apiGet(cpage.request, `/artifacts/${home.id}`);
    expect(seen.status).toBe(200);
    expect(seen.body.category).toBeNull();
  } finally {
    await other.close();
  }
});

test.describe("OAuth consent", () => {
  test("signed out: sign in, see client and redirect host, Allow returns a working code", async ({
    page,
  }) => {
    const redirectUri = loopbackRedirect();
    const host = new URL(redirectUri).host;
    const clientId = await registerClient(page, "Claude", redirectUri);
    const { verifier, challenge } = pkce();
    const state = b64url(randomBytes(12));
    await page.route(`${new URL(redirectUri).origin}/**`, (route) =>
      route.fulfill({ status: 200, contentType: "text/plain", body: "callback reached" }),
    );

    // Signed out: authorize -> consent -> sign-in with next -> back to consent.
    await page.goto(authorizeUrl(clientId, redirectUri, challenge, state));
    await expect(page).toHaveURL(/\/login\?next=%2Foauth%2Fconsent%3Frequest%3D/);
    const email = uniqueEmail("oauth");
    const since = new Date(Date.now() - 1000).toISOString();
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Send sign-in link" }).click();
    await page.getByLabel("Six-digit code").fill(await latestCode(page.request, email, { since }));
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/oauth\/consent\?request=/);

    await expect(page.getByRole("heading", { level: 1 })).toContainText("Connect Claude to Plinth");
    await expect(page.getByText(host, { exact: true })).toBeVisible();
    await expect(page.getByText(email)).toBeVisible();
    await expect(page.getByText("Read artifacts")).toBeVisible();
    await expect(page.getByText("Answer mentions")).toBeVisible();
    // One click by default; the name and client type are behind "Change name".
    await expect(page.getByLabel("Name this connection")).toHaveCount(0);
    await page.getByRole("button", { name: "Change name" }).click();
    await expect(page.getByLabel("Name this connection")).toHaveValue("Claude");
    await expect(page.getByLabel("Client")).toHaveValue("claude");
    await page.getByLabel("Name this connection").fill("Work Claude");
    await page.getByRole("button", { name: "Allow" }).click();

    await page.waitForURL((u) => u.host === host);
    const back = new URL(page.url());
    expect(back.pathname).toBe("/callback");
    expect(back.searchParams.get("state")).toBe(state);
    const code = back.searchParams.get("code");
    expect(code).toBeTruthy();

    // The code is real: exchange it and use the access token over MCP.
    const tok = await page.request.post(`${APP_ORIGIN}/oauth/token`, {
      form: {
        grant_type: "authorization_code",
        code: code ?? "",
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      },
    });
    expect(tok.status()).toBe(200);
    const { access_token } = (await tok.json()) as { access_token: string };
    const client = await mcpClient(access_token);
    try {
      expect((await tool(client, "list_artifacts", {})).isError).toBe(false);
    } finally {
      await client.close();
    }

    await page.goto("/connections");
    const conn = page.getByRole("listitem").filter({ hasText: "Work Claude" });
    await expect(conn).toContainText("OAuth");
    await expect(conn).toContainText("Claude");
  });

  test("one-click Allow names the connection after the client; the Connect panel sees it", async ({
    page,
  }) => {
    await seedContextSession(page.context(), uniqueEmail("oneclick"));
    const watcher = await page.context().newPage();
    await watcher.goto("/connections");
    // Nothing connected yet, so the panel is open and waiting.
    await expect(watcher.getByRole("heading", { name: "Connect an agent" })).toBeVisible();

    const allowOnce = async (expectedName: string) => {
      const redirectUri = loopbackRedirect();
      const clientId = await registerClient(page, "Claude Code", redirectUri);
      const { challenge } = pkce();
      await page.route(`${new URL(redirectUri).origin}/**`, (route) =>
        route.fulfill({ status: 200, contentType: "text/plain", body: "callback reached" }),
      );
      await page.goto(authorizeUrl(clientId, redirectUri, challenge, "s1"));
      await expect(page.getByText("Saved as")).toBeVisible();
      await expect(page.locator(".pl-acct-consent__label")).toHaveText(expectedName);
      await page.getByRole("button", { name: "Allow" }).click();
      await page.waitForURL((u) => u.host === new URL(redirectUri).host);
      expect(new URL(page.url()).searchParams.get("code")).toBeTruthy();
    };

    await allowOnce("Claude Code");
    await expect(watcher.getByText("Claude Code is connected.")).toBeVisible({ timeout: 10_000 });
    await expect(watcher.getByText("Try this first")).toBeVisible();
    await expect(
      watcher.getByRole("listitem").filter({ hasText: "Claude Code" }).first(),
    ).toContainText("OAuth");

    // A second connection from the same client gets a distinct name.
    await watcher.getByRole("button", { name: "Connect another agent" }).click();
    await allowOnce("Claude Code 2");
    await expect(watcher.getByText("Claude Code 2 is connected.")).toBeVisible({
      timeout: 10_000,
    });
    await watcher.close();
  });

  test("Deny returns access_denied; an unknown request says it expired", async ({ page }) => {
    await seedContextSession(page.context(), uniqueEmail("deny"));
    const redirectUri = loopbackRedirect();
    const clientId = await registerClient(page, "Some tool", redirectUri);
    const { challenge } = pkce();
    await page.route(`${new URL(redirectUri).origin}/**`, (route) =>
      route.fulfill({ status: 200, contentType: "text/plain", body: "callback reached" }),
    );
    await page.goto(authorizeUrl(clientId, redirectUri, challenge, "s1"));
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Connect Some tool");
    await page.getByRole("button", { name: "Change name" }).click();
    await expect(page.getByLabel("Client")).toHaveValue("other");
    await page.getByRole("button", { name: "Deny" }).click();
    await page.waitForURL((u) => u.host === new URL(redirectUri).host);
    const back = new URL(page.url());
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s1");
    expect(back.searchParams.get("code")).toBeNull();

    await page.goto("/oauth/consent?request=not-a-real-request");
    await expect(page.getByRole("heading", { name: "This request has expired" })).toBeVisible();
  });
});
