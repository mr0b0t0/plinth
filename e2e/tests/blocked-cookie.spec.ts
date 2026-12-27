// A browser that refuses the content cookie (docs/security.md "Viewer flow"; Safari without
// partitioned cookies): the frame says the browser blocked the page and what to do, not that
// access expired. The refusal is simulated by removing Set-Cookie from the enter exchange.
// PLINTH_E2E_SHOTS=<dir> writes review screenshots.
import path from "node:path";
import { expect, test } from "@playwright/test";
import { newApiContext, publishArtifact, uniqueEmail } from "../support/api.ts";
import { seedToken } from "../support/db.ts";
import { CURRENT_FRAME } from "../support/poll.ts";
import { shotsDir } from "../support/shots.ts";

test("a refused content cookie is explained in the frame", async ({ page }) => {
  const { token } = await seedToken(uniqueEmail("blocked-cookie"));
  const src = await publishArtifact(await newApiContext(), token, {
    title: "Garden plan",
    html: "<!doctype html><title>Garden plan</title><h1>Garden plan</h1>",
    visibility: "unlisted",
  });
  await page.route("**/__plinth/enter?*", async (route) => {
    const res = await route.fetch({ maxRedirects: 0 });
    const { "set-cookie": refused, ...headers } = res.headers();
    expect(refused).toContain("Partitioned");
    // route.fetch saved it in the context's own jar, as a page load would.
    await page.context().clearCookies({ name: /plinth_content$/ });
    await route.fulfill({ status: res.status(), headers });
  });

  await page.goto(`/a/${src.slug}`);
  const frame = page.frameLocator(CURRENT_FRAME);
  await expect(frame.getByRole("heading")).toHaveText("Your browser blocked this page", {
    timeout: 15_000,
  });
  await expect(frame.getByText("update Safari")).toBeVisible();

  const dir = shotsDir("blocked-cookie");
  if (dir) await page.screenshot({ path: path.join(dir, `${test.info().project.name}.png`) });
});
