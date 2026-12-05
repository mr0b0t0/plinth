// "Make a copy" in the ⋯ menu (docs/spec.md "Making a copy"): the version on screen becomes v1 of a
// new private artifact the signed-in person owns, and the page moves to it. One item, for anyone
// signed in who can open the artifact, its owner too; nothing for someone without an account
// (a viewer confirmed by code, a signed-out link viewer), and nothing where this instance does not
// publish the type. The Worker decides again (POST /api/v1/artifacts/:ref/copy).
import { CopySimpleIcon } from "@phosphor-icons/react";
import { API, APP_ROUTES, type PublishResult, route } from "@plinth/shared";
import { ApiRequestError, api } from "../../lib/api.ts";
import { navigate } from "../../lib/router.tsx";
import { currentSession } from "../../lib/session.ts";
import { showToast } from "../ui/index.ts";
// Types only: stageItems.tsx imports this file, so a value import back would be a cycle.
import type { MenuItem, StageContext } from "./stageItems.tsx";

export const COPY_LABEL = "Make a copy";
export const COPYING_LABEL = "Making a copy…";

// One copy at a time: a second choice while the first is on its way does nothing.
let copying = false;

/** Whether the person here may be offered a copy: signed in, and the type is published here. */
export function copyOffered(c: Pick<StageContext, "gate" | "config">): boolean {
  if (c.gate.live?.sign_in) return false;
  const session = currentSession();
  if (session.loading || session.me === null) return false;
  const type = c.config?.artifact_types?.find((t) => t.id === c.gate.artifact.type);
  return type?.available ?? true;
}

/** Copy the version on screen, then open the copy. */
export async function makeCopy(ref: string, version: number): Promise<void> {
  if (copying) return;
  copying = true;
  try {
    const r = await api<PublishResult>(route(API.copy, { ref }), {
      method: "POST",
      body: { version },
    });
    navigate(route(APP_ROUTES.artifact, { slug: r.slug }));
    // A whiteboard copies its blocks and arrows after the version; say so when they did not come.
    const unseeded = r.warnings?.some((w) => w.code === "board_not_seeded");
    showToast(
      unseeded
        ? {
            title: "Copied to your artifacts",
            description: "Its blocks and arrows could not be copied.",
            tone: "warning",
          }
        : { title: "Copied to your artifacts", tone: "success" },
    );
  } catch (e) {
    showToast({
      title: "Could not make a copy",
      description: e instanceof ApiRequestError ? e.message : "Try again in a moment.",
      tone: "danger",
    });
  } finally {
    copying = false;
  }
}

export const makeCopyItem: MenuItem = (c) =>
  copyOffered(c)
    ? [
        {
          label: COPY_LABEL,
          icon: CopySimpleIcon,
          onSelect: () => void makeCopy(c.gate.artifact.id, c.gate.artifact.version),
        },
      ]
    : [];
