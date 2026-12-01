// `plinth start` points to the GitHub repository once per Plinth home, in an interactive terminal
// only: never when stdout is a pipe or a file, never in CI, and never at the cost of startup.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { setupInstance, startInstance } from "../../../apps/worker/scripts/instance.mjs";
import { GITHUB_NOTE, GITHUB_NOTE_MARKER, inCi, showGithubNote } from "../bin/github-note.mjs";

const tmp = mkdtempSync(path.join(tmpdir(), "plinth-github-note-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

let homes = 0;
function freshHome() {
  const home = path.join(tmp, `home-${++homes}`);
  mkdirSync(home);
  return home;
}

/** A stand-in for stdout that records what is written. */
function terminal(isTTY) {
  const lines = [];
  return { isTTY, lines, write: (s) => lines.push(s) };
}

describe("the GitHub note on plinth start", () => {
  it("is shown once on a terminal, then never again for that home", () => {
    const home = freshHome();
    const out = terminal(true);
    assert.equal(showGithubNote(home, { out, env: {} }), true);
    assert.deepEqual(out.lines, [`${GITHUB_NOTE}\n`]);
    assert.ok(existsSync(path.join(home, GITHUB_NOTE_MARKER)));
    assert.equal(showGithubNote(home, { out, env: {} }), false);
    assert.equal(out.lines.length, 1);
  });

  it("is not shown when stdout is not a terminal, and stays due for a later one", () => {
    const home = freshHome();
    const out = terminal(false);
    assert.equal(showGithubNote(home, { out, env: {} }), false);
    assert.deepEqual(out.lines, []);
    assert.ok(!existsSync(path.join(home, GITHUB_NOTE_MARKER)));
    assert.equal(showGithubNote(home, { out: terminal(true), env: {} }), true);
  });

  it("is not shown in CI", () => {
    for (const env of [
      { CI: "true" },
      { CI: "1" },
      { GITHUB_ACTIONS: "true" },
      { CONTINUOUS_INTEGRATION: "true" },
      { CI: "false", GITLAB_CI: "true" },
    ]) {
      const home = freshHome();
      const out = terminal(true);
      assert.equal(showGithubNote(home, { out, env }), false, JSON.stringify(env));
      assert.deepEqual(out.lines, []);
      assert.ok(!existsSync(path.join(home, GITHUB_NOTE_MARKER)));
    }
    assert.equal(inCi({ CI: "false" }), false);
    assert.equal(inCi({ CI: "0" }), false);
    assert.equal(inCi({}), false);
  });

  it("skips the line when the home cannot record it", () => {
    const missing = path.join(tmp, "no-such-home");
    const out = terminal(true);
    assert.equal(showGithubNote(missing, { out, env: {} }), false);
    const file = path.join(tmp, "a-file");
    writeFileSync(file, "");
    assert.equal(showGithubNote(file, { out, env: {} }), false);
    assert.deepEqual(out.lines, []);
  });

  it("is printed by start after the app's address, and a failing hook does not stop start", async () => {
    const home = freshHome();
    // A stand-in for wrangler: migrations succeed, and `dev` exits at once, so start returns 1.
    const fake = path.join(home, "fake-wrangler.mjs");
    writeFileSync(fake, "process.exit(process.argv.includes('dev') ? 3 : 0);\n");
    const runtime = {
      label: "test",
      layout: { main: "/x/worker.js", assetsDir: "/x/web", migrationsDir: "/x/migrations" },
      wrangler: { command: process.execPath, args: [fake], cwd: home },
      startCommand: () => "plinth start",
      log: () => {},
    };
    await setupInstance({ email: "me@example.com", home, port: "9772" }, runtime);

    const printed = [];
    const out = terminal(true);
    const log = console.log;
    console.log = (line) => printed.push(line);
    try {
      const started = () => {
        printed.push("<started>");
        showGithubNote(home, { out, env: {} });
      };
      assert.equal(await startInstance({ home }, { ...runtime, started }), 1);
      assert.equal(
        await startInstance(
          { home },
          {
            ...runtime,
            started: () => {
              throw new Error("boom");
            },
          },
        ),
        1,
      );
    } finally {
      console.log = log;
    }
    const open = printed.findIndex((l) => l.startsWith("> Open "));
    assert.ok(open >= 0, "start printed the address");
    assert.equal(printed[open + 1], "<started>");
    assert.deepEqual(out.lines, [`${GITHUB_NOTE}\n`]);
  });
});
