// The artifact on view: one 44px bar (breadcrumb, version, access and, while the page is edited
// on it, its save status on the left; History, Comments, Share and a ⋯ menu on the right, and
// Present for a deck), the artifact in a sandboxed frame filling the rest,
// an optional comments panel, and a one-line banner naming the platform with a report link
// (required on every artifact page) and, unless the operator turned it off (SHOW_SOURCE_LINK), a
// link to Plinth's source: "Hosted on Plinth, open source" when signed in, "Published with Plinth"
// (Plinth linking to the source) when signed out. The banner is app chrome: nothing is ever added
// to the artifact itself.
//
// The ⋯ menu, the controls on the right of the bar, the save status and the strip under the bar
// are item lists (stageItems.tsx): this component holds the state and hands every item one
// StageContext.
//
// Owners and editors who may edit on the page (gate.live, signed in, not blocked) get the frame in
// edit mode from the moment it loads, with no toggle (useLiveEdit). Comments work beside it: the
// panel opens without leaving edit mode or reloading the frame, and its "Pin to an element" asks
// the editing frame to pick a place (`pick`), since review mode's bridge would need a reload.

import { FileIcon } from "@phosphor-icons/react";
import {
  API,
  APP_ROUTES,
  type CommentInfo,
  type PageAnchor,
  route,
  type ViewGate,
  viewFrameName,
} from "@plinth/shared";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { Link } from "../../lib/router.tsx";
import { useSession } from "../../lib/session.ts";
import { useTheme } from "../../lib/theme.ts";
import { CommentsPanel } from "../artifact/CommentsPanel.tsx";
import { VersionPicker } from "../artifact/VersionPicker.tsx";
import { useStagePageComments } from "../comments/usePageComments.ts";
import { useMediaQuery } from "../editor/useMediaQuery.ts";
import { LogoMark } from "../Logo.tsx";
import { SkipLink } from "../layout/AppShell.tsx";
import { LegalLinks } from "../layout/LegalLinks.tsx";
import { IconProvider, Skeleton, Toaster, VISIBILITY_META } from "../ui/index.ts";
import { useEditArrival } from "./editArrival.ts";
import { type CommentPin, pageAnchorOf, useFrameComment } from "./frameComment.ts";
import { contentOriginOf, shareLink } from "./gate.ts";
import { type AskWhat, newFrameKey, withFrameKey } from "./rendererProtocol.ts";
import { ShareDialog } from "./ShareDialog.tsx";
import { StageFrame } from "./StageFrame.tsx";
import {
  BAR_CONTROLS,
  STAGE_DIALOGS,
  STATUS_ITEMS,
  STRIP_ITEMS,
  type StageContext,
  type StageItem,
} from "./stageItems.tsx";
import { useDesignLink } from "./useDesignLink.ts";
import { useEditStart } from "./useEditStart.ts";
import { useLiveEdit } from "./useLiveEdit.ts";
import { useLiveDataRelay } from "./useLiveView.ts";
import { usePresentation } from "./usePresentation.ts";
import type { WatchPause } from "./useVersionWatch.ts";
import { type UpdateHandlers, useViewUpdate } from "./useViewUpdate.ts";
import "./viewer.css";

type OkGate = Extract<ViewGate, { status: "ok" }>;

/** Below this width History and Share fold into the ⋯ menu. Keep in step with viewer.css. */
export const VIEWER_COMPACT_QUERY = "(max-width: 52rem)";

export interface ViewerStageProps {
  gate: OkGate;
  slug: string;
  /** Opened through a permanent version link (/a/:slug/v/:n). */
  pinned: boolean;
  commentsOpen: boolean;
  onToggleComments: () => void;
  /** Link to the current version. */
  currentHref: string;
  /** Fetch a fresh gate (on-page editing: after a solo discard or review, a lost session). */
  onReload?: () => void;
  /**
   * On-page editing is on or off (#36): on from the moment the page opens for whoever may edit
   * here. The comments panel never puts an editing frame in review mode (the comment-anchoring
   * frame, which needs a reload): the page keeps review mode off while editing.
   */
  onEditModeChange?: (on: boolean) => void;
  /** How the version watch must treat the frame while the doc is edited on its page. */
  onPauseChange?: (pause: WatchPause) => void;
  /**
   * The save status names a version the bar's picker does not show yet (one saved from the page, or
   * published meanwhile): the page reads its gate now, so both name the same version.
   */
  onVersionSeen?: () => void;
  /** The frame is in review mode (the comment-anchoring frame). */
  review?: boolean;
  /** Leaves review mode: the page closes the comments panel and loads the frame without it. */
  onLeaveReview?: () => void;
  /**
   * Live views: whether signals are pushed, and a count that moves each time the page's shared
   * data changed; the frame's runtime is told both (useLiveDataRelay).
   */
  liveData?: { pushed: boolean; tick: number };
  /**
   * Live views: a newer version waiting to be applied, and how to apply it (useViewUpdate). Absent:
   * the page swaps the frame itself, as before.
   */
  update?: UpdateHandlers;
}

export { canEdit } from "./stageItems.tsx";

/** Each item's element, in list order, keyed by the item's id. */
function renderItems(items: readonly StageItem[], c: StageContext) {
  return items.map((item) => <Fragment key={item.id}>{item.render(c)}</Fragment>);
}

/** Open threads in a comments list. */
export function openThreadCount(items: CommentInfo[]): number {
  return items.filter((c) => !c.parent_id && c.status === "open").length;
}

/** Access in words, for the pill next to the version ("Anyone with the link"). */
const ACCESS_PILL: Record<OkGate["artifact"]["visibility"], string> = {
  public: "Public",
  unlisted: "Anyone with the link",
  password: "Password",
  allowlist: "Private",
};

export function ViewerStage({
  gate,
  slug,
  pinned,
  commentsOpen,
  onToggleComments,
  currentHref,
  onReload,
  onEditModeChange,
  onPauseChange,
  onVersionSeen,
  review,
  onLeaveReview,
  liveData,
  update: updateHandlers,
}: ViewerStageProps) {
  const { me, config, loading: sessionLoading, failed: sessionFailed } = useSession();
  // Known to be signed out (not still loading, not a failed load): the banner's "Plinth" then
  // links to the source repository, where a visitor can find the project. Signed-in people keep
  // the link to their artifacts.
  const signedOut = !sessionLoading && !sessionFailed && me === null;
  const [theme, setTheme] = useTheme();
  const [shareOpen, setShareOpen] = useState(false);
  // The STAGE_DIALOGS entry open now, by id (Board settings), or null.
  const [dialog, setDialog] = useState<string | null>(null);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [openCount, setOpenCount] = useState<number | null>(null);
  // The comments, for a page that declares `comments` (its threads and pins); the panel keeps
  // them current while open.
  const [commentItems, setCommentItems] = useState<CommentInfo[] | null>(null);
  const compact = useMediaQuery(VIEWER_COMPACT_QUERY);
  const { artifact, role } = gate;
  const isOwner = role === "owner";
  const appOrigin = config?.app_origin ?? window.location.origin;
  const link = shareLink(appOrigin, artifact.slug, pinned ? artifact.version : undefined);
  const contentOrigin = contentOriginOf(gate.enter_url, artifact.id, config);
  const nextTheme = theme === "dark" ? "light" : "dark";
  const access = VISIBILITY_META[artifact.visibility];
  const AccessIcon = access.icon;

  const historyHref = route(APP_ROUTES.history, { slug });
  const reportHref = route(APP_ROUTES.report, { slug });
  const settingsHref = route(APP_ROUTES.settings, { slug });
  const statsHref = route(APP_ROUTES.artifactStats, { slug });

  // The open-thread count on the Comments toggle. The panel reports it while open; while closed
  // it is read once (and again after the panel closes). Failures just hide the number.
  useEffect(() => {
    if (commentsOpen) return;
    const ctrl = new AbortController();
    api<{ items: CommentInfo[] }>(route(API.comments, { ref: artifact.id || slug }), {
      signal: ctrl.signal,
    })
      .then((res) => {
        setOpenCount(openThreadCount(res.items));
        setCommentItems(res.items);
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [artifact.id, slug, commentsOpen]);

  // Comments from the page: it may open the composer with its own anchors (gate.page_comments).
  const pageComments = useStagePageComments({
    gate,
    frame,
    contentOrigin,
    opaque: config?.content_isolation === "opaque",
    items: commentItems,
    blocked: shareOpen || dialog !== null,
    commentsOpen,
    openComments: onToggleComments,
  });

  // On-page editing of a doc or a sheet (#36): owners and editors on the current version only.
  // Their frame gets a fresh key in its address on every load (rendererProtocol.ts withFrameKey),
  // and the app accepts its editing messages only with that key.
  // One key per frame load: a new enter_url is a new load, a refreshed gate for the same frame is
  // not.
  // "Comment" from the frame (an in-frame `ask`): answered once the hook below exists.
  const commentFromFrame = useRef<(anchor: PageAnchor | null, what?: AskWhat) => void>(
    () => undefined,
  );
  const editable = gate.live !== undefined;
  const frameKey = useMemo(
    () => (editable && gate.enter_url ? newFrameKey() : null),
    [editable, gate.enter_url],
  );
  const frameSrc = frameKey ? withFrameKey(gate.enter_url, frameKey) : gate.enter_url;
  const barRef = useRef<HTMLElement>(null);
  const live = useLiveEdit({
    gate,
    frame,
    contentOrigin,
    config,
    frameKey,
    onReload: onReload ?? (() => undefined),
    onLeave: () => (barRef.current ?? actionsButton())?.focus(),
    onAsk: (anchor, what) => commentFromFrame.current(pageAnchorOf(anchor), what),
    onPicked: (anchor) => {
      setPicked((p) => ({ n: (p?.n ?? 0) + 1, anchor: anchor ? pageAnchorOf(anchor) : null }));
    },
    // Unknown while the session loads: the rescue store waits for it.
    // Unknown (undefined) while the session loads or could not be read; null: no one signed in.
    userId: sessionLoading || (sessionFailed && !me) ? undefined : (me?.id ?? null),
  });
  const editing = live.editing;
  // `?edit` (New and Import): the focus on the frame's first block or cell.
  useEditStart(live);
  // The comments panel's "Pin to an element" while editing: the frame picks (useLiveEdit.pick),
  // and the place it names comes back here, numbered so each pick is taken once.
  const [picked, setPicked] = useState<{ n: number; anchor: PageAnchor | null } | null>(null);
  // While editing, comments are about the page the frame loaded: the frame is never reloaded under
  // an editor, so a pin placed in the composer stays when the draft is published meanwhile.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one value per frame load
  const frameVersion = useMemo(() => artifact.version, [frameSrc]);
  // A solo frame that published its own copy is not reloaded: it shows that version, and the bar
  // (the picker, "You are viewing") says so, rather than an older version.
  const own = live.ownVersion;
  const stageGate: OkGate =
    own !== null && own > artifact.version
      ? { ...gate, artifact: { ...artifact, version: own } }
      : gate;
  // While a version waits for review, the page still shows the changes made on their base: the
  // bar names that base, whenever the room's news of the newer version arrived.
  const shownVersion =
    editing && live.phase === "conflict"
      ? live.review?.base || live.status?.base_version || stageGate.artifact.version
      : stageGate.artifact.version;
  // Presenting a deck: the slide, full screen, presenter view and its audience window. Present in
  // review mode leaves review mode first.
  const present = usePresentation({
    gate,
    frame,
    contentOrigin,
    config,
    slug,
    review,
    leaveReview: onLeaveReview,
  });
  // A design keeps the board on view in the address (#board=<id>).
  useDesignLink({ available: artifact.type === "design", frame, contentOrigin, config });
  // Presenting holds a newer version until it ends, also while the room's draft socket is open
  // (a deck's frame follows the draft only when nobody presents from it).
  const pause: WatchPause = present.pause ?? live.pause;
  // Live views: shared-data changes reach the page's runtime (origin isolation only).
  useLiveDataRelay({
    frame,
    contentOrigin,
    enabled:
      config?.content_isolation === "origin" &&
      !config.content_path_fallback &&
      gate.data?.available === true,
    pushed: liveData?.pushed === true,
    dataTick: liveData?.tick ?? 0,
  });
  useEffect(() => {
    onPauseChange?.(pause);
  }, [pause, onPauseChange]);
  // Live views: a newer version is applied in place, with the page's state, or held while the
  // viewer is using a page that declares `hold` (viewUpdate.ts).
  const update = useViewUpdate({
    frame,
    contentOrigin,
    config,
    gate,
    pinned,
    pause,
    review: review === true,
    handlers: updateHandlers,
  });
  // A version published while presenting waits; once presenting ends, the deck catches up.
  const presented = useRef(false);
  useEffect(() => {
    const was = presented.current;
    presented.current = present.pause !== null;
    if (was && present.pause === null && !pinned) {
      if (artifact.version < artifact.current_version) onReload?.();
    }
  }, [present.pause, pinned, artifact.version, artifact.current_version, onReload]);
  useEffect(() => {
    onEditModeChange?.(editing);
  }, [editing, onEditModeChange]);
  // The version the save status names (saved as, or published meanwhile) and the picker agree.
  const named = Math.max(live.savedVersion ?? 0, live.status?.conflict_version ?? 0);
  useEffect(() => {
    if (!pinned && named > artifact.version) onVersionSeen?.();
  }, [named, pinned, artifact.version, onVersionSeen]);

  // The toggle gets focus back when the panel closes.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const closeComments = () => {
    onToggleComments();
    requestAnimationFrame(() => toggleRef.current?.focus());
  };
  // Comments open beside edit mode: nothing is published and the frame stays as it is.
  const toggleComments = () => onToggleComments();

  const headerRef = useRef<HTMLElement>(null);
  /** The ⋯ button: where focus goes when the control that had it went away. */
  const actionsButton = () =>
    headerRef.current?.querySelector<HTMLElement>('button[aria-label="Artifact actions"]') ?? null;
  // `?edit` where this person cannot start editing here. "Sign in to edit" is in the ⋯ menu: focus
  // goes to the menu's button.
  useEditArrival(gate, () => actionsButton()?.focus());
  // "Comment" from the frame: the comments panel, opened as the Comments toggle opens it, with the
  // composer pinned to the place the renderer named, edit mode staying on. Forgotten once the
  // panel closes.
  const [pin, setPin] = useState<CommentPin | null>(null);
  const pinCount = useRef(0);
  useEffect(() => {
    if (!commentsOpen) setPin(null);
  }, [commentsOpen]);
  commentFromFrame.current = useFrameComment({
    blocked: shareOpen || dialog !== null,
    panelOpen: commentsOpen,
    open: (anchor, what) => {
      // The panel opens beside edit mode: nothing is published, the frame is not reloaded.
      if (!commentsOpen) toggleComments();
      pinCount.current += 1;
      setPin({ n: pinCount.current, anchor, what });
    },
  });
  // While the frame shows the whole-draft review, toasts keep clear of its choices.
  useEffect(() => {
    if (!live.reviewing) return;
    document.body.classList.add("pl-reviewing");
    return () => document.body.classList.remove("pl-reviewing");
  }, [live.reviewing]);
  // A notice button that published or discarded unmounts with focus in it: move focus on, to the
  // ⋯ button (or the stage).
  const refocusIfLost = () => {
    requestAnimationFrame(() => {
      const a = document.activeElement;
      if (a && a !== document.body && a.isConnected) return;
      (actionsButton() ?? document.getElementById("main"))?.focus();
    });
  };
  const signInHref = `${APP_ROUTES.login}?next=${encodeURIComponent(currentHref)}`;

  const stage: StageContext = {
    gate: stageGate,
    pinned,
    config,
    compact,
    frame,
    contentOrigin,
    live,
    editing,
    present,
    update,
    hrefs: {
      current: currentHref,
      history: historyHref,
      report: reportHref,
      settings: settingsHref,
      stats: statsHref,
      signIn: signInHref,
    },
    comments: {
      open: commentsOpen,
      count: openCount,
      toggleRef,
      close: closeComments,
      toggle: toggleComments,
    },
    refs: { bar: barRef },
    theme: { next: nextTheme, set: setTheme },
    actions: {
      openShare: () => setShareOpen(true),
      refocusAfterNotice: refocusIfLost,
      reload: () => onReload?.(),
      openDialog: setDialog,
    },
  };

  return (
    <IconProvider>
      <SkipLink />
      <div
        className={`pl-viewer${commentsOpen ? " pl-viewer--panel" : ""}${editing ? " pl-viewer--editing" : ""}${present.paired ? " pl-viewer--audience" : ""}`}
      >
        <header className="pl-viewer__bar" ref={headerRef}>
          <div className="pl-viewer__crumbs">
            {isOwner ? (
              <>
                <Link to={APP_ROUTES.dashboard} className="pl-viewer__crumb">
                  <FileIcon size={16} aria-hidden="true" />
                  <span className="pl-viewer__crumb-label">Artifacts</span>
                </Link>
                <span className="pl-viewer__sep" aria-hidden="true">
                  /
                </span>
              </>
            ) : (
              <Link
                to={me ? APP_ROUTES.dashboard : APP_ROUTES.home}
                className="pl-viewer__home"
                aria-label={me ? "Plinth, go to your artifacts" : "Plinth, go to home"}
              >
                <LogoMark size={16} />
              </Link>
            )}
            <h1 className="pl-viewer__title" title={artifact.title}>
              {artifact.title}
            </h1>
          </div>
          <div className="pl-viewer__version">
            <VersionPicker slug={slug} current={artifact.current_version} shown={shownVersion} />
          </div>
          {renderItems(STATUS_ITEMS, stage)}
          {isOwner && (
            <span className="pl-viewer__access" title={access.description}>
              <AccessIcon size={14} aria-hidden="true" />
              <span className="visually-hidden">Visibility: </span>
              {ACCESS_PILL[artifact.visibility]}
            </span>
          )}
          <div className="pl-viewer__actions">{renderItems(BAR_CONTROLS, stage)}</div>
        </header>
        <main id="main" tabIndex={-1} className="pl-viewer__stage">
          {renderItems(STRIP_ITEMS, stage)}
          <div className="pl-viewer__room">
            <div className="pl-viewer__frame-wrap">
              <StageFrame
                ref={setFrame}
                src={frameSrc}
                title={`${artifact.title}, version ${artifact.version}`}
                name={viewFrameName(artifact.version)}
                isolation={config?.content_isolation}
                loadingLabel={`Loading version ${artifact.version}`}
              />
            </div>
            {commentsOpen && (
              <div className="pl-viewer__panel">
                <CommentsPanel
                  artifactId={artifact.id}
                  slug={slug}
                  version={editing ? frameVersion : artifact.version}
                  frame={frame}
                  contentOrigin={contentOrigin}
                  opaque={config?.content_isolation === "opaque"}
                  onClose={closeComments}
                  onOpenCountChange={setOpenCount}
                  onItemsChange={setCommentItems}
                  agents={gate.ask?.targets}
                  pinTo={pin}
                  framePick={
                    editing && live.canPick
                      ? { start: () => live.pick(true), stop: () => live.pick(false), picked }
                      : undefined
                  }
                  {...pageComments}
                />
              </div>
            )}
          </div>
        </main>
        <footer className="pl-viewer__banner">
          {signedOut && config?.source_url ? (
            <span>
              Published with{" "}
              <a href={config.source_url} target="_blank" rel="noopener noreferrer">
                Plinth
              </a>
            </span>
          ) : (
            <span>
              Hosted on <Link to={APP_ROUTES.home}>Plinth</Link>
              {config?.source_url && (
                <>
                  {", "}
                  <a href={config.source_url} target="_blank" rel="noopener noreferrer">
                    open source
                  </a>
                </>
              )}
            </span>
          )}
          <span aria-hidden="true">·</span>
          <Link to={reportHref}>Report this artifact</Link>
          <span aria-hidden="true" className="pl-viewer__banner-wide">
            ·
          </span>
          <nav aria-label="Legal" className="pl-viewer__banner-wide pl-viewer__legal">
            <LegalLinks />
          </nav>
        </footer>
      </div>
      {STAGE_DIALOGS.map(
        (d) =>
          d.id === dialog && (
            <Fragment key={d.id}>{d.render(stage, () => setDialog(null))}</Fragment>
          ),
      )}
      <ShareDialog
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        link={link}
        slug={slug}
        visibility={artifact.visibility}
        isOwner={isOwner}
      />
      <Toaster />
    </IconProvider>
  );
}

/** Placeholder while the gate loads: the same bar and an empty stage. */
export function ViewerSkeleton() {
  return (
    <div className="pl-viewer" aria-busy="true">
      <header className="pl-viewer__bar">
        <div className="pl-viewer__crumbs">
          <span className="pl-viewer__home">
            <LogoMark size={16} />
          </span>
          <Skeleton width="10rem" height="0.875rem" />
        </div>
      </header>
      <main id="main" tabIndex={-1} className="pl-viewer__stage">
        <span className="visually-hidden" role="status">
          Opening artifact
        </span>
        <div className="pl-viewer__frame-wrap pl-viewer__frame-wrap--empty" />
      </main>
    </div>
  );
}
