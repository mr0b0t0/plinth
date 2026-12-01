// One line pointing to the source repository, printed when `plinth start` brings an instance up:
// once per Plinth home (~/.plinth, or PLINTH_HOME), only in an interactive terminal, never in CI.
// A marker file in the home records that it was shown. Any error skips the line: it never blocks
// or fails startup. The client commands (bin/client/) never print it.
import { writeFileSync } from "node:fs";
import path from "node:path";

export const GITHUB_NOTE =
  "Plinth is open source: https://github.com/mr0b0t0/plinth (a star helps others find it)";

/** The marker file, in the Plinth home next to the instance folders. */
export const GITHUB_NOTE_MARKER = ".github-note-shown";

/** Variables CI services set; CI=false or CI=0 does not count. */
const CI_VARS = [
  "CONTINUOUS_INTEGRATION",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "CIRCLECI",
  "TRAVIS",
  "BUILDKITE",
  "JENKINS_URL",
  "TEAMCITY_VERSION",
  "TF_BUILD",
  "CODEBUILD_BUILD_ID",
  "BITBUCKET_BUILD_NUMBER",
  "DRONE",
];

export function inCi(env) {
  if (env.CI && env.CI !== "false" && env.CI !== "0") return true;
  return CI_VARS.some((v) => env[v]);
}

/**
 * Print the note to `out` if this home has not shown it yet. Returns whether it was printed.
 * Creating the marker with `wx` both records it and makes a second start (or a concurrent one)
 * skip it.
 */
export function showGithubNote(home, { out = process.stdout, env = process.env } = {}) {
  try {
    if (!out.isTTY || inCi(env)) return false;
    writeFileSync(path.join(home, GITHUB_NOTE_MARKER), `${new Date().toISOString()}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    out.write(`${GITHUB_NOTE}\n`);
    return true;
  } catch {
    return false;
  }
}
