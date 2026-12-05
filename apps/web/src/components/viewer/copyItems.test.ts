// "Make a copy" in the ⋯ menu: offered to anyone signed in who can open the artifact (its owner
// too), never to someone without an account or where the instance does not publish the type; it
// copies the version on screen and opens the copy.
import { beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
  state: { loading: false, me: { id: "u1" } as unknown, config: null } as {
    loading: boolean;
    me: unknown;
    config: null;
  },
}));
const calls = vi.hoisted(() => ({
  api: vi.fn(),
  navigate: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../../lib/session.ts", () => ({ currentSession: () => session.state }));
vi.mock("../../lib/api.ts", async (orig) => ({
  ...(await orig<typeof import("../../lib/api.ts")>()),
  api: calls.api,
}));
vi.mock("../../lib/router.tsx", () => ({ navigate: calls.navigate }));
vi.mock("../ui/index.ts", () => ({ showToast: calls.toast }));

import { ApiRequestError } from "../../lib/api.ts";
import { COPY_LABEL, makeCopy, makeCopyItem } from "./copyItems.ts";
import type { StageContext } from "./stageItems.tsx";

function context(
  more: { role?: string | null; type?: string; signIn?: boolean; available?: boolean } = {},
) {
  return {
    gate: {
      role: more.role ?? null,
      artifact: { id: "art1", type: more.type ?? "html", version: 3 },
      live: more.signIn ? { sign_in: true } : null,
    },
    config: {
      artifact_types: [{ id: more.type ?? "html", available: more.available ?? true }],
    },
  } as unknown as StageContext;
}

const labels = (c: StageContext) => makeCopyItem(c).map((e) => ("label" in e ? e.label : ""));

beforeEach(() => {
  session.state = { loading: false, me: { id: "u1" }, config: null };
  calls.api.mockReset();
  calls.navigate.mockReset();
  calls.toast.mockReset();
});

describe("Make a copy", () => {
  it("is offered to anyone signed in who can open it, the owner too", () => {
    for (const role of [null, "viewer", "commenter", "editor", "owner"]) {
      expect(labels(context({ role }))).toEqual([COPY_LABEL]);
    }
  });

  it("is not offered without an account, while the session loads, or for a type turned off here", () => {
    session.state = { loading: false, me: null, config: null };
    expect(labels(context())).toEqual([]);
    session.state = { loading: true, me: null, config: null };
    expect(labels(context())).toEqual([]);
    session.state = { loading: false, me: { id: "u1" }, config: null };
    expect(labels(context({ signIn: true, role: "editor" }))).toEqual([]);
    expect(labels(context({ type: "whiteboard", available: false }))).toEqual([]);
  });

  it("copies the version on screen and opens the copy", async () => {
    calls.api.mockResolvedValue({ slug: "copy-of-plan", id: "new1" });
    const item = makeCopyItem(context())[0];
    if (item && "onSelect" in item) item.onSelect?.();
    await vi.waitFor(() => expect(calls.navigate).toHaveBeenCalledWith("/a/copy-of-plan"));
    expect(calls.api).toHaveBeenCalledWith("/artifacts/art1/copy", {
      method: "POST",
      body: { version: 3 },
    });
    expect(calls.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Copied to your artifacts" }),
    );
  });

  it("says when a board's blocks and arrows did not come along", async () => {
    calls.api.mockResolvedValue({
      slug: "copy-of-board",
      warnings: [{ code: "board_not_seeded", file: "board.json", message: "…" }],
    });
    await makeCopy("art1", 1);
    expect(calls.navigate).toHaveBeenCalledWith("/a/copy-of-board");
    expect(calls.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "Its blocks and arrows could not be copied.",
        tone: "warning",
      }),
    );
  });

  it("says why when the copy is refused, and stays on the page", async () => {
    calls.api.mockRejectedValue(
      new ApiRequestError(403, "quota_exceeded", "Artifact limit reached (100)."),
    );
    await makeCopy("art1", 3);
    expect(calls.navigate).not.toHaveBeenCalled();
    expect(calls.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Could not make a copy",
        description: "Artifact limit reached (100).",
        tone: "danger",
      }),
    );
  });

  it("makes one copy at a time", async () => {
    let resolve: (v: unknown) => void = () => undefined;
    calls.api.mockReturnValue(new Promise((r) => (resolve = r)));
    const first = makeCopy("art1", 3);
    await makeCopy("art1", 3);
    expect(calls.api).toHaveBeenCalledTimes(1);
    resolve({ slug: "copy" });
    await first;
  });
});
