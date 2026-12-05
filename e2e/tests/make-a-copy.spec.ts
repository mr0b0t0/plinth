// "Make a copy" (docs/spec.md "Making a copy"): someone signed in opens an artifact they can view,
// chooses Make a copy in the ⋯ menu and lands on their own private copy, "Copy of <title>", with
// the same page and files; the original is untouched. A signed-out link viewer is not offered it.
// Runs in the light, dark and mobile projects; PLINTH_E2E_SHOTS=<dir> writes review screenshots.
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { apiGet, newApiContext, publishArtifact, uniqueEmail } from "../support/api.ts";
import { seedSession, seedToken } from "../support/db.ts";
import { CURRENT_FRAME } from "../support/poll.ts";
import { shotsDir } from "../support/shots.ts";

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Garden plan</title>
<link rel="stylesheet" href="css/site.css"></head>
<body><h1>Garden plan</h1><p class="note">Tomatoes by the south wall.</p></body></html>`;
const CSS = ".note{color:rgb(0, 128, 0)}";

async function shot(page: Page, name: string): Promise<void> {
  const dir = shotsDir("make-a-copy");
  if (dir)
    await page.screenshot({ path: path.join(dir, `${test.info().project.name}-${name}.png`) });
}

/** The ⋯ menu, open; at phone width it holds History and Share too. */
async function openActions(page: Page) {
  await page.getByRole("button", { name: "Artifact actions" }).click();
  return page.getByRole("menu", { name: "Artifact actions" });
}

test("a viewer makes their own copy from the ⋯ menu and lands on it", async ({ page, context }) => {
  test.setTimeout(60_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { token } = await seedToken(uniqueEmail("copy-owner"));
  const req = await newApiContext();
  const src = await publishArtifact(req, token, {
    title: "Garden plan",
    html: PAGE,
    assets: [{ path: "css/site.css", content: CSS }],
  });

  const me = uniqueEmail("copy-viewer");
  await seedSession(context, me);
  await page.goto(`/a/${src.slug}`);
  await expect(page.frameLocator(CURRENT_FRAME).locator("h1")).toHaveText("Garden plan", {
    timeout: 15_000,
  });
  const menu = await openActions(page);
  const item = menu.getByRole("menuitem", { name: "Make a copy" });
  await expect(item).toBeVisible();
  await shot(page, "menu");
  await item.click();

  await expect(page).not.toHaveURL(new RegExp(`/a/${src.slug}$`), { timeout: 15_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Copy of Garden plan" })).toBeVisible();
  await expect(page.getByText("Copied to your artifacts")).toBeVisible();
  const frame = page.frameLocator(CURRENT_FRAME);
  await expect(frame.locator(".note")).toHaveText("Tomatoes by the south wall.", {
    timeout: 15_000,
  });
  // The stylesheet came along: it is the copy's own file, served from the copy's origin.
  await expect(frame.locator(".note")).toHaveCSS("color", "rgb(0, 128, 0)");
  await shot(page, "copy");

  // The copy is the viewer's own and private; the original stays as it was.
  const slug = /\/a\/([^/?#]+)/.exec(page.url())?.[1] ?? "";
  const copy = await apiGet(page.request, `/artifacts/${slug}`);
  expect(copy.body).toMatchObject({
    title: "Copy of Garden plan",
    current_version: 1,
    visibility: "allowlist",
  });
  const original = await apiGet(req, `/artifacts/${src.id}`, { token });
  expect(original.body).toMatchObject({ title: "Garden plan", current_version: 1 });
  // The owner of the copy manages it: Settings is in its menu.
  const own = await openActions(page);
  await expect(own.getByRole("menuitem", { name: "Settings" })).toBeVisible();
});

test("a signed-out link viewer is not offered a copy", async ({ page }) => {
  const { token } = await seedToken(uniqueEmail("copy-anon"));
  const req = await newApiContext();
  const src = await publishArtifact(req, token, { title: "Open page" });
  await page.goto(`/a/${src.slug}`);
  await expect(page.frameLocator(CURRENT_FRAME).locator("h1")).toBeVisible({ timeout: 15_000 });
  const menu = await openActions(page);
  await expect(menu.getByRole("menuitem").first()).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Make a copy" })).toHaveCount(0);
});
