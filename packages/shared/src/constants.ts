// Constants shared by the Worker and the web app. Anything a self-hoster may change is an env var
// (see apps/worker/src/config.ts); these are the fixed rules and the defaults.

export const PRODUCT_NAME = "Plinth";

export const VISIBILITIES = ["public", "unlisted", "password", "allowlist"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export const ROLES = ["viewer", "commenter", "editor"] as const;
export type Role = (typeof ROLES)[number];

/**
 * Where an artifact is edited (docs/spec.md "Published from code"): "code" when its source lives
 * in code that is published from (the CLI's folder publish and the GitHub Action say so), "page"
 * otherwise.
 */
export const ARTIFACT_EDITING = ["code", "page"] as const;
export type ArtifactEditing = (typeof ARTIFACT_EDITING)[number];

/** Effective role of a principal on one artifact. `owner` is never stored in access_grants. */
export type EffectiveRole = Role | "owner";

export const CLIENT_TYPES = ["claude", "codex", "other"] as const;
export type ClientType = (typeof CLIENT_TYPES)[number];

export const MENTION_STATES = ["pending", "claimed", "done", "failed"] as const;
export type MentionState = (typeof MENTION_STATES)[number];

/**
 * Where a pending mention is (docs/spec.md "Mention wake-ups"): "sent" while an agent session was
 * woken for it and has not claimed it yet, "waiting" while no session has it. Null once claimed.
 */
export const MENTION_DELIVERIES = ["sent", "waiting"] as const;
export type MentionDelivery = (typeof MENTION_DELIVERIES)[number];

export const COMMENT_STATUSES = ["open", "resolved"] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];

export const REPORT_STATES = ["open", "actioned", "dismissed"] as const;
export type ReportState = (typeof REPORT_STATES)[number];

/** Publish warning codes (PublishWarning.code), one per line. Advisory: never blocks a publish. */
export const PUBLISH_WARNING_CODES = [
  "missing_file",
  "root_absolute",
  "blocked_host",
  "insecure_url",
  "opaque_module",
  "not_scanned",
  "live_draft",
  "slides_setting",
  "slide_empty",
  "slide_dense",
  "slide_markup",
  "ds_inert_markup",
  "ds_missing_font",
  "ds_no_dark_theme",
  "ds_deprecated_alias",
  "design_system_unavailable",
  "design_system_outdated",
  "board_not_seeded",
  "sensitive_file",
] as const;
export type PublishWarningCode = (typeof PUBLISH_WARNING_CODES)[number];

/**
 * The local record of which project files a user chose for which artifact (docs/spec.md, "Project
 * files for a page"). Agents keep it at the project root, never publish it and never commit it: it
 * lists artifact ids, and an id opens an unlisted artifact.
 */
export const PROJECT_FILES_RECORD = ".plinth-files.json";

export type SensitivePathRule =
  | { kind: "name"; value: string }
  | { kind: "prefix"; value: string; suffix?: string; except?: readonly string[] }
  | { kind: "extension"; value: string }
  | { kind: "folder"; value: string }
  | { kind: "path"; value: string };

/**
 * File names that usually hold secrets, for the advisory sensitive_file publish warning. Names only:
 * a secret in an ordinary file name is not caught. The project files record is on the list because
 * its artifact ids open unlisted artifacts, not because it holds a key. One rule per line.
 *
 * Each rule is matched against the lowercased path split at "/". `name`: a whole segment. `prefix`:
 * a segment starts with `value` (and ends with `suffix` when given), unless it is one of `except`.
 * `extension`: the last segment ends with `value`. `folder`: a segment before the last one. `path`:
 * the path ends with these segments (`.docker/config.json` matches `x/.docker/config.json`).
 */
export const SENSITIVE_PATH_RULES: readonly SensitivePathRule[] = [
  { kind: "name", value: ".env" },
  { kind: "name", value: ".npmrc" },
  { kind: "name", value: ".pypirc" },
  { kind: "name", value: ".netrc" },
  { kind: "name", value: ".git-credentials" },
  { kind: "name", value: ".dev.vars" },
  { kind: "name", value: ".htpasswd" },
  { kind: "name", value: ".envrc" },
  { kind: "name", value: ".pgpass" },
  { kind: "name", value: "id_rsa" },
  { kind: "name", value: "id_dsa" },
  { kind: "name", value: "id_ecdsa" },
  { kind: "name", value: "id_ed25519" },
  { kind: "name", value: "credentials.json" },
  { kind: "name", value: "terraform.tfstate" },
  { kind: "name", value: PROJECT_FILES_RECORD },
  { kind: "prefix", value: ".env.", except: [".env.example", ".env.sample", ".env.template"] },
  { kind: "prefix", value: "service-account", suffix: ".json" },
  { kind: "extension", value: ".pem" },
  { kind: "extension", value: ".key" },
  { kind: "extension", value: ".p12" },
  { kind: "extension", value: ".pfx" },
  { kind: "extension", value: ".keystore" },
  { kind: "extension", value: ".jks" },
  { kind: "extension", value: ".tfstate" },
  { kind: "extension", value: ".tfvars" },
  { kind: "extension", value: ".p8" },
  { kind: "extension", value: ".ppk" },
  { kind: "folder", value: ".git" },
  { kind: "folder", value: ".ssh" },
  { kind: "folder", value: ".aws" },
  { kind: "folder", value: ".gnupg" },
  { kind: "folder", value: ".kube" },
  { kind: "path", value: ".docker/config.json" },
];

/**
 * Token scopes. A personal access token or OAuth grant carries a space-separated subset.
 * `mentions:watch` is for the mention relay on the user's computer (docs/spec.md "Mention
 * wake-ups"): it sees that requests wait (task and artifact ids only) and routes them to sessions,
 * and can't read or claim them. It is never a default and never offered for personal access
 * tokens (TOKEN_SCOPES).
 */
export const SCOPES = ["artifacts:read", "artifacts:write", "mentions", "mentions:watch"] as const;
export type Scope = (typeof SCOPES)[number];
/** What an agent connection gets when it asks for no scope, and what token dialogs offer. */
export const TOKEN_SCOPES = ["artifacts:read", "artifacts:write", "mentions"] as const;
export const DEFAULT_SCOPES: readonly Scope[] = TOKEN_SCOPES;

/**
 * Agent names that `@name` in a comment maps to a client type. `agent:other` covers every client
 * that is not Claude or Codex (ChatGPT, Cursor, Gemini…). It holds a ":", which no connection's
 * mention handle can (mentionHandle), so it never reads like a mention of a connection labelled
 * "Agent" (`@agent`).
 */
export const MENTION_AGENT_NAMES: Record<string, ClientType> = {
  claude: "claude",
  codex: "codex",
  "agent:other": "other",
};

/**
 * The client type an `@name` maps to (MENTION_AGENT_NAMES), or undefined. Own keys only, so a
 * name such as `constructor` never reads an inherited property as a client type.
 */
export function mentionAgentType(name: string): ClientType | undefined {
  return Object.hasOwn(MENTION_AGENT_NAMES, name) ? MENTION_AGENT_NAMES[name] : undefined;
}

/**
 * The target label of a task that a comment's `request_to` creates, per client type: the mention
 * of that client type (MENTION_AGENT_NAMES).
 */
export const REQUEST_TARGET_LABELS: Record<ClientType, string> = {
  claude: "@claude",
  codex: "@codex",
  other: "@agent:other",
};

const KB = 1024;
const MB = 1024 * KB;

/**
 * Asset paths: relative, no leading "/", not under the reserved prefix, no empty segment ("a//b"),
 * no trailing "/", and no "." or ".." segment.
 */
export const ASSET_PATH_RE =
  /^(?!\/)(?!__plinth\/)(?!.*\/\/)(?!.*\/$)(?!(?:.*\/)?\.\.?(?:\/|$))[A-Za-z0-9._\-/]+$/;

/**
 * A manifest entry's server-written `stored_at`: `v<m>[.<nonce>]/<path>`, relative to
 * `artifacts/<id>/`. Group 3 (the path) must also pass ASSET_PATH_RE on its own.
 */
export const STORED_AT_RE = /^v([1-9]\d{0,8})(?:\.([a-z0-9]{12}))?\/(.+)$/;

/** Lowercase hex SHA-256. */
export const SHA256_RE = /^[0-9a-f]{64}$/;

/** Prefix of the single-use upload token start_upload mints. resolveBearer never accepts it. */
export const UPLOAD_TOKEN_PREFIX = "plinth_up_";

/** The first CLI release with `plinth upload`; start_upload offers commands.npx from it on. */
export const MIN_UPLOAD_CLI_VERSION = "0.4.0";

export const LIMITS = {
  /** Bytes of HTML per version. */
  maxHtmlBytes: 5 * MB,
  /** Bytes of Markdown (content.md) per version of a doc artifact. */
  maxDocBytes: 1 * MB,
  /** Bytes of Markdown (slides.md) per version of a slides artifact. */
  maxSlidesBytes: 1 * MB,
  /** Slides in one deck. */
  maxSlides: 500,
  // On-page doc editing (#36, packages/shared/src/liveDoc.ts). A live draft keeps maxDocBytes.
  /** Lines in a live doc draft. */
  maxLiveDocLines: 50_000,
  /**
   * Lines in a design system's live draft (its line projection, designSystemLive.ts), which is
   * pretty JSON and so runs longer than the file it projects: a system past it is not edited on
   * its page (agents change it).
   */
  maxLiveProjectionLines: 200_000,
  /**
   * Characters in the JSON part of a design system's live draft. The room counts them before it
   * writes the projection out, so a small file that nests or indents into a huge text is not
   * edited on its page either.
   */
  maxLiveProjectionChars: 8 * MB,
  /** One doc-socket frame, either way (a page room uses ROOM_MAX_MESSAGE_BYTES). */
  liveDocFrameBytes: 64 * KB,
  /** A lease whose holder sent no edit for this long may be taken over. */
  liveLeaseIdleS: 60,
  /** How often a holder with typing it cannot send yet says its lease is in use (`keep`). */
  liveLeaseKeepS: 20,
  /** Unsaved live drafts across one owner's artifacts. */
  maxLiveDraftsPerOwner: 20,
  /** JSON body of POST/PUT /artifacts and /mcp (inline assets travel as base64). */
  maxInlineRequestBytes: 40 * MB,
  /** Most asset files per version any instance may allow (zod's max; MAX_ASSETS_PER_VERSION's ceiling). */
  maxAssetsCeiling: 900,
  /** Highest MAX_VERSION_BYTES an instance may set (wall time and quota). */
  maxVersionBytesCeiling: 64 * MB,
  /** Tar headers and padding allowed on top of the version limit in one bundle. */
  bundleOverheadBytes: 8 * MB,
  /** One file in a bundle (the source file keeps its own limit). */
  maxBundleFileBytes: 25 * MB,
  /**
   * Bytes in flight to R2 while a bundle streams. The reader allocates the next file only once it
   * fits beside them (a bigger file waits until none is in flight).
   */
  bundleInFlightBytes: 16 * MB,
  /** The pax records and GNU long names before one tar entry, in total. */
  maxTarMetaBytes: 64 * KB,
  /** Bundle requests one upload ticket may start. */
  maxTicketAttempts: 5,
  /** Text scanned for publish warnings, in total and per file. */
  maxScanBytes: 8 * MB,
  maxScanFileBytes: 2 * MB,
  /** Publish warnings returned, before a final "and N more". */
  maxWarnings: 50,
  maxAssetPathLength: 200,
  maxTitleLength: 200,
  /** An artifact's category name (docs/spec.md "Categories"). */
  maxCategoryLength: 60,
  /** Category names list_artifacts and GET /categories return, most-used first. */
  maxCategoriesListed: 500,
  /** The most artifacts one GET /artifacts or list_artifacts returns; without a limit, 500. */
  maxArtifactsListed: 2000,
  /** Categories one owner may share (docs/spec.md "Category sharing and personal categories"). */
  maxCategorySharesPerOwner: 100,
  /** Artifacts a portal lists, most recently updated first. */
  maxPortalItems: 500,
  maxNoteLength: 500,
  maxCommentLength: 10_000,
  maxLabelLength: 80,
  maxAllowlistEmails: 200,
  minPasswordLength: 6,
  maxPasswordLength: 200,
  maxReportReasonLength: 2_000,
  // Shared data (docs/spec.md "Shared data and viewer identity"). Fixed rules, not env vars.
  /** Collections in one artifact's shared data. */
  maxDataCollections: 50,
  /** Nesting depth of one shared-data document (objects and arrays). */
  maxDataDepth: 16,
  /** Documents per page of a shared-data list. */
  maxDataListLimit: 200,
  /** Operations in one write_artifact_data call. */
  maxDataOps: 50,
  /** Collection names in a page's plinth-data-shared tag. */
  maxDataShared: 20,
  /** Bytes of design HTML (design.html) per version of a design artifact. */
  maxDesignBytes: 2 * MB,
  /**
   * Files one publish, update or upload copies from other artifacts (copy_files; docs/spec.md
   * "Copying files from another artifact"), the distinct source versions they come from, and their
   * bytes in total.
   */
  maxCopyFiles: 64,
  maxCopySources: 4,
  maxCopyBytes: 32 * MB,
  /** Bytes of JSON (system.json) per version of a design system artifact. */
  maxDesignSystemBytes: 1 * MB,
  /** The design system format's limits (packages/shared/src/designSystem.ts). */
  designSystem: {
    maxTokens: 2000,
    /** Path segments of one token, its own name included. */
    maxDepth: 8,
    /** Objects and arrays nested in system.json, the root included ($extensions too). */
    maxJsonDepth: 32,
    maxAliasChain: 16,
    maxValueLength: 256,
    maxNameLength: 120,
    maxDescriptionBytes: 4 * KB,
    maxGuidelinesBytes: 200 * KB,
    maxCssBytes: 100 * KB,
    maxFonts: 16,
    maxComponents: 200,
    maxComponentTextBytes: 8 * KB,
    maxComponentCssBytes: 50 * KB,
    maxExamples: 20,
    maxExampleNameLength: 80,
    maxExampleHtmlBytes: 20 * KB,
    minExampleHeight: 40,
    maxExampleHeight: 1200,
    defaultExampleHeight: 160,
    /** Errors parseDesignSystem reports, at most. */
    maxErrors: 50,
  },
  /** People listed in one artifact's stats (the most recent; `people_total` says how many). */
  maxStatsPeople: 500,
  // Sheets (docs/spec.md "Sheets", packages/shared/src/sheet/). Fixed, like the doc limits.
  /** Bytes of JSON lines (sheet.jsonl) per version of a sheet. */
  maxSheetBytes: 1 * MB,
  /** Data rows (lines after the header). */
  maxSheetRows: 10_000,
  /** Columns, A to CV. */
  maxSheetColumns: 100,
  /** Bytes of one row line. */
  maxSheetRowBytes: 32 * KB,
  /** Characters in one cell. */
  maxSheetCellChars: 4_000,
  /** Characters in one formula, its = included. */
  maxSheetFormulaChars: 2_000,
  /** Formula cells in one sheet. */
  maxSheetFormulaCells: 50_000,
  /** Parentheses, calls and signs nested in one formula. */
  maxSheetFormulaDepth: 32,
  /** Ops in one edit_sheet call. */
  maxSheetOps: 200,
  /** Cells one edit_sheet call writes. */
  maxSheetOpCells: 10_000,
  /**
   * Empty rows one edit_sheet set may add between the sheet's last row and the row it writes
   * (a set at B5000 on a sheet of 10 data rows would add 4,988). Past it the op is refused with
   * reason "too_far_past_end": append_rows or insert_rows add rows on purpose.
   */
  maxSheetSetGapRows: 1_000,
  /**
   * Formula characters one edit_sheet call rewrites. Each insert or delete of rows or columns
   * re-reads every formula in the sheet to move its references, so this bounds the call's CPU:
   * four passes over a sheet that is all formulas.
   */
  maxSheetOpShiftChars: 4 * MB,
  /** Cells one read_sheet call returns, at most. */
  maxSheetReadCells: 10_000,
  /** Cells read_sheet returns when the call names no limit. */
  defaultSheetReadCells: 2_000,
  /** Formula steps the renderer spends on one sheet (the Worker uses SHEET_EVAL_BUDGET). */
  sheetEvalBrowserBudget: 20_000_000,
  /** Bytes of a CSV or .xlsx file a publish or update imports. */
  maxSheetImportBytes: 2 * MB,
  /** Bytes an .xlsx import may decompress in all (its parts' XML). */
  maxSheetImportInflatedBytes: 24 * MB,
  // Who is viewing (docs/spec.md "Who is viewing: names and the people list").
  /** A display name as stored (users.name, PATCH /api/v1/me). */
  maxDisplayNameLength: 100,
  /** Code points of a display name as pages, rooms and agents see it. */
  maxPageDisplayNameLength: 64,
  /** The `q` of a people search. */
  maxPeopleQueryLength: 100,
  /**
   * Bytes of JSON (board.json) a publish or update of a whiteboard may send: its settings and, on
   * a new or empty board, its starting blocks and arrows (packages/shared/src/whiteboard.ts).
   */
  maxBoardBytes: 512 * KB,
} as const;

/** The windows an owner can pick for one artifact's stats, in UTC days. */
export const STATS_RANGES = [7, 30, 90, 365] as const;

/**
 * VIEW_LOG_RETENTION_DAYS: how long each counted open is kept with who made it, before the cron
 * folds it into the artifact's all-time count. The minimum keeps the 90-day trends whole.
 */
export const VIEW_LOG_DEFAULTS = { retentionDays: 365 } as const;
export const VIEW_LOG_BOUNDS = { retentionDays: [90, 3650] } as const;

/**
 * Invitation emails an instance sends per UTC day (docs/spec.md "Invitation emails"), set by the
 * operator because they share the email provider's quota with sign-in and viewing codes.
 * `perDay` (INVITATION_EMAILS_PER_DAY): every owner together; 0 turns invitation emails off.
 * `perOwnerPerDay` (INVITATION_EMAILS_PER_OWNER_PER_DAY): one owner's sharing changes.
 */
export const INVITATION_DEFAULTS = { perDay: 1000, perOwnerPerDay: 20 } as const;
export const INVITATION_BOUNDS = {
  perDay: [0, 1_000_000],
  perOwnerPerDay: [1, 10_000],
} as const;

export const TTL = {
  /** Magic link and six-digit code. */
  loginCodeMs: 15 * 60 * 1000,
  /** Code a viewer types to confirm an allowlisted email. */
  viewerCodeMs: 15 * 60 * 1000,
  /** One-time viewer token, exchanged on the content host for a cookie. */
  viewerTokenMs: 60 * 1000,
  /** Host-only viewer cookie on one artifact's content subdomain. */
  contentCookieS: 12 * 60 * 60,
  /**
   * How long the content cookie stays in the browser while VIEW_COUNTS is on, so its anonymous
   * visitor id outlives the 12-hour pass (docs/spec.md "Artifact stats"). The pass inside still
   * expires after contentCookieS; past that the cookie only carries the visitor id.
   */
  visitorIdS: 30 * 24 * 60 * 60,
  /**
   * An in-chat preview's content cookie (MCP Apps, docs/spec.md "In-chat previews"): one look at
   * one version in an agent's thread. Each render mints a fresh one, so it is kept short.
   */
  previewCookieS: 10 * 60,
  /** App session cookie. */
  sessionS: 30 * 24 * 60 * 60,
  /** App-host cookie proving a viewer confirmed an allowlisted email. */
  viewerSessionS: 7 * 24 * 60 * 60,
  /** App-host cookie proving a viewer entered an artifact's password. */
  passwordPassS: 12 * 60 * 60,
  oauthCodeMs: 10 * 60 * 1000,
  /** A claimed mention task nobody completed becomes claimable again after this. */
  mentionClaimMs: 30 * 60 * 1000,
  /**
   * How long an agent session gets to claim a mention it was woken for before another session's
   * watch may be offered it (docs/spec.md "Mention wake-ups").
   */
  mentionOfferMs: 3 * 60 * 1000,
  oauthAccessTokenS: 60 * 60,
  oauthRefreshTokenS: 90 * 24 * 60 * 60,
  /** An upload ticket from start_upload. */
  uploadTicketMs: 30 * 60 * 1000,
  /** The receiving lease one bundle request holds on its ticket, and its deadline to arrive. */
  uploadReceivingMs: 10 * 60 * 1000,
  /**
   * How long past its expiry an upload ticket's status (GET /api/v1/uploads/:id) stays readable,
   * so a commit that landed near the deadline can still be confirmed; the row is deleted after.
   */
  uploadStatusMs: 24 * 60 * 60 * 1000,
} as const;

/**
 * Mention wake-ups (docs/spec.md "Mention wake-ups"): watches that bring @mentions to the agent
 * session that should act on them.
 */
export const MENTION_WATCH = {
  /** How often a client polls a watch (the MCP task's pollIntervalMs, the relay's period). */
  pollMs: 15_000,
  /** A watch that has not polled for this long is not live: offers go to another one. */
  liveMs: 75_000,
  /**
   * An MCP task watch ends (completes with a "watch again" result) after this, inside the seven
   * days Claude follows a task in cloud sessions and chats.
   */
  taskLifetimeMs: 6 * 24 * 60 * 60 * 1000,
  /** The ttlMs an MCP task watch reports: its lifetime plus a day to read the result. */
  taskTtlMs: 7 * 24 * 60 * 60 * 1000,
  /** A relay watch nobody polled for this long has ended (its computer is off or the relay quit). */
  relayIdleMs: 15 * 60 * 1000,
  /** Wake-ups per mention: after this many unclaimed offers it waits for someone to look. */
  maxOffers: 3,
  /** Working MCP task watches per connection; a newer one ends the oldest. */
  maxTaskWatchesPerConnection: 50,
  /** Working relay watches per relay connection; a newer one ends the oldest. */
  maxRelayWatchesPerConnection: 200,
  /** Watches one relay poll may ask about. */
  maxPollIds: 100,
  /** Pending mentions one poll looks at, across the watches it polls (D1 binds 100 values). */
  maxCandidates: 50,
  /** Mentions one wake-up hands over. */
  maxOffersPerWake: 20,
  /** Watches one connection may start per hour (MCP tasks and relay watches together). */
  startsPerConnectionPerHour: 300,
  /** Relay polls one connection may make per ten minutes (every session's monitor counts). */
  relayPollsPerConnectionPer10Min: 1200,
} as const;

/** The MCP tasks extension (protocol revision 2026-07-28), as clients and servers name it. */
export const MCP_TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** The MCP events extension (SEP-3415), as clients and servers name it. */
export const MCP_EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** MCP Events for mention wake-ups (docs/spec.md "Mention wake-ups"). */
export const MENTION_EVENTS = {
  /** A subscription's lifetime when the client suggests none (or no expiry), and its bounds. */
  defaultTtlMs: 24 * 60 * 60 * 1000,
  minTtlMs: 60 * 60 * 1000,
  maxTtlMs: 7 * 24 * 60 * 60 * 1000,
  /** Live subscriptions per connection. */
  maxSubscriptionsPerConnection: 20,
  /** How long a callback stays verified for its connection. */
  callbackVerifiedMs: 24 * 60 * 60 * 1000,
  /** One webhook POST's time limit. */
  timeoutMs: 10_000,
  /** Deliveries one cron run or one comment sends. */
  deliveriesPerRun: 50,
  /** What events/poll suggests between polls. */
  pollMs: 30_000,
} as const;

export const RATE_LIMITS = {
  loginPerEmailPerHour: 5,
  loginPerIpPerHour: 20,
  codeAttemptsPerEmailPerHour: 10,
  /** Review-account password sign-ins (REVIEW_LOGIN_*) from one address, right or wrong. */
  reviewLoginAttemptsPerIpPerHour: 10,
  /**
   * Wrong review-account passwords across all addresses before that sign-in locks for the rest of
   * the hour, so guessing cannot be spread over many IPs.
   */
  reviewLoginFailuresPerHour: 20,
  passwordAttemptsPerArtifactPerIpPerHour: 10,
  /** Across all addresses, so guessing cannot be spread over many IPs. */
  passwordAttemptsPerArtifactPerHour: 100,
  viewerCodesPerEmailPerHour: 5,
  commentsPerUserPerHour: 60,
  reportsPerIpPerHour: 10,
  /** GET /a/<slug>/source without signing in: generous, like other link-viewer reads. */
  sourceReadsPerIpPerHour: 600,
  /**
   * Upload bundle or status requests from one address that name no live ticket (wrong id or token,
   * a revoked credential). Real clients miss rarely; this bounds the D1 reads guessing costs.
   */
  uploadMissesPerIpPerHour: 60,
  /** Reads of an artifact's people list (/__plinth/api/v1/people) per reader per artifact. */
  peopleReadsPerViewerPerHour: 600,
  /** Invitation emails one sharing change may send, so one request stays within Worker limits. */
  invitationsPerChange: 40,
  /** Invitation emails one address may receive, from every owner together. */
  invitationsPerRecipientPerDay: 10,
  /**
   * Invitation emails one owner may send one address, below invitationsPerRecipientPerDay, so one
   * account cannot use up an address's daily invitations for everyone else.
   */
  invitationsPerOwnerPerRecipientPerDay: 3,
} as const;

export const DEFAULTS = {
  maxArtifactsPerUser: 100,
  maxPublishesPerHour: 60,
  /** Stored bytes per account across all versions of live artifacts (1 GiB). */
  maxStorageBytesPerUser: 1024 * 1024 * 1024,
  /** Bytes of source plus assets per version (MAX_VERSION_BYTES). */
  maxVersionBytes: 50 * MB,
  /** Asset files per version (MAX_ASSETS_PER_VERSION). */
  maxAssetsPerVersion: 511,
  publicMinAccountAgeHours: 72,
  cdnAllowlist: [
    "cdnjs.cloudflare.com",
    "cdn.jsdelivr.net",
    "unpkg.com",
    "cdn.tailwindcss.com",
    "code.jquery.com",
    "cdn.plot.ly",
  ],
  /** Shared data limits (DATA_* env vars). */
  data: {
    maxDocsPerArtifact: 1000,
    maxBytesPerArtifact: 1 * MB,
    /** Across all of an owner's artifacts. */
    maxBytesPerUser: 16 * MB,
    maxDocBytes: 16 * 1024,
    writesPerViewerPerHour: 300,
    writesPerArtifactPerHour: 2000,
    /**
     * A whiteboard's own caps (DATA_BOARD_*), in place of the three above: its blocks, arrows,
     * sections and tables are documents, so a board holds more and larger ones than a poll.
     */
    board: {
      maxDocsPerArtifact: 2000,
      maxBytesPerArtifact: 2 * MB,
      maxDocBytes: 200 * 1024,
    },
  },
  /** Formula steps one read_sheet call may spend (SHEET_EVAL_BUDGET, 10,000 to 20,000,000). */
  sheetEvalBudget: 200_000,
} as const;

/**
 * Server-side design export (docs/spec.md "Designs"): a PNG of one artboard, or a PDF of every
 * board or one, rendered by Browser Rendering. DESIGN_EXPORT switches it; DESIGN_EXPORTS_PER_HOUR
 * bounds how many one person (or one address, signed out) may start per hour.
 */
export const DESIGN_EXPORT = {
  formats: ["png", "pdf"],
  /** PNG pixel scales: each CSS px becomes this many device pixels per side. */
  scales: [1, 2],
  /**
   * The largest file one export makes, in bytes (24 MiB). The Worker holds the whole file in its
   * 128 MB isolate (the browser sends it as base64), so a PDF is read in pieces and refused once
   * it passes this, and a PNG is checked before it is decoded.
   */
  maxBytes: 25_165_824,
  /**
   * The largest PNG, in device pixels: width x height x scale^2. A PNG takes at most about 4 bytes
   * a pixel (RGBA that does not compress, such as noise), so any PNG within it fits in maxBytes,
   * and the browser's base64 message, its string and the decoded file stay near 60 MB together.
   * A board of at most 1,000,000 px exports at 2x, every preset at 1x.
   */
  maxPixels: 4_000_000,
  /** DESIGN_EXPORTS_PER_HOUR's default and bounds. */
  perHour: 30,
  perHourBounds: [1, 1000],
  /** DESIGN_EXPORTS_PER_INSTANCE_PER_HOUR's default and bounds: every export on the instance. */
  perInstancePerHour: 120,
  perInstancePerHourBounds: [1, 100_000],
  /**
   * DESIGN_EXPORTS_PER_ARTIFACT_PER_HOUR's default and bounds: exports of one artifact by people
   * other than its owner and editors.
   */
  perArtifactPerHour: 20,
  perArtifactPerHourBounds: [1, 10_000],
  /**
   * Exports rendering at once across the instance, beside the thumbnails' own two (Browser
   * Rendering limits the account's concurrent browsers).
   */
  maxConcurrent: 2,
} as const;
export type DesignExportFormat = (typeof DESIGN_EXPORT.formats)[number];

/**
 * Browsers accept a `__Host-` cookie only when it is Secure, has Path=/ and no Domain, and no other
 * host (a sibling subdomain included) can set or overwrite one. Every app cookie uses it.
 */
export const HOST_COOKIE_PREFIX = "__Host-";

/**
 * App cookie names as set over https (and on localhost, where Secure cookies work over http). A
 * plain-http instance on another name cannot set Secure cookies; there the Worker drops the
 * `__Host-` prefix (apps/worker/src/lib/cookies.ts appCookieName).
 */
export const COOKIES = {
  /** App session (people). Host-only on APP_HOST. */
  session: "__Host-plinth_session",
  /** Double-submit CSRF token. Host-only on APP_HOST, readable by the app's own JS. */
  csrf: "__Host-plinth_csrf",
  /** Confirmed allowlist email for a viewer without an account. Host-only on APP_HOST. */
  viewer: "__Host-plinth_viewer",
  /** Password pass for one artifact, name suffixed with the artifact id. Host-only on APP_HOST. */
  passwordPassPrefix: "__Host-plinth_pw_",
  /**
   * Viewer cookie on one artifact's content subdomain. Host-only on that subdomain. No `__Host-`
   * prefix: in the staging path fallback it is scoped to the artifact's path on the app host.
   */
  content: "plinth_content",
} as const;

export const CSRF_HEADER = "x-plinth-csrf";

/** Paths on a content host under this prefix are served by Plinth, never by the artifact. */
export const CONTENT_RESERVED_PREFIX = "/__plinth/";

/**
 * Header every request to an artifact's shared-data API (/__plinth/api/) must carry. It is not
 * CORS-safelisted, so a cross-origin request needs a preflight, which the content host never answers.
 */
export const CONTENT_DATA_HEADER = "x-plinth-data";

/**
 * Header a typed renderer's page sends on its shared-data writes, naming the format it reads and
 * writes (`db.collection(name, { format })`); a whiteboard's writes without the current one are
 * refused (whiteboard.ts BOARD_PAGE_FORMAT). It adds nothing to the checks on CONTENT_DATA_HEADER.
 */
export const CONTENT_FORMAT_HEADER = "x-plinth-format";

/**
 * Capabilities a page may declare with <meta name="plinth-capabilities" content="data viewer">,
 * one token per line, in the order lists and the stored JSON use (the declaration registry; the
 * auxiliary metas are in data.ts):
 * - `declares`: the token alone makes a declaration. `viewer` does not: the viewer is learned
 *   through the data API or the room, so `viewer` alone declares nothing.
 * - `needs`: tokens it counts only with, all of them (none: it counts on its own).
 * - `stored`: `always` keys are in every stored declaration; `declared` keys only when the token
 *   is declared, so a declaration without it is stored byte for byte as before the token existed.
 * `room` is the live room (presence and broadcast, packages/shared/src/room.ts), not shared data.
 * `comments`: the page may open the comment composer with its own anchors (`plinth.comments`,
 * packages/shared/src/pageComments.ts). It is not shared data either.
 * `people` lets the owner and editors list, from the page, everyone the artifact is shared with.
 * `hold`: while the viewer is using the page (focus inside its frame), a newer version waits behind
 * an Update button instead of replacing it (docs/spec.md "Live views"). Not shared data either.
 */
export const CAPABILITY_TOKENS = [
  { token: "data", declares: true, needs: [], stored: "always" },
  { token: "viewer", declares: false, needs: [], stored: "always" },
  { token: "room", declares: true, needs: [], stored: "declared" },
  { token: "comments", declares: true, needs: [], stored: "declared" },
  { token: "people", declares: false, needs: ["data", "viewer"], stored: "declared" },
  { token: "hold", declares: true, needs: [], stored: "declared" },
] as const satisfies readonly {
  token: string;
  declares: boolean;
  needs: readonly string[];
  stored: "always" | "declared";
}[];
export type DataCapability = (typeof CAPABILITY_TOKENS)[number]["token"];
export const DATA_CAPABILITIES: readonly DataCapability[] = CAPABILITY_TOKENS.map((t) => t.token);

/** Query parameter that turns on review mode (comment anchoring bridge) on a content host. */
export const REVIEW_MODE_PARAM = "plinth-review";

/** postMessage protocol between the app and the bridge script injected in review mode. */
export const BRIDGE_MESSAGE_SOURCE = "plinth-bridge";

/** postMessage protocol between the app and a typed artifact's renderer (artifactTypes.ts). */
export const RENDERER_MESSAGE_SOURCE = "plinth-renderer";
export const RENDERER_PROTOCOL_VERSION = 1;

/** The files a sheet's frame builds when the app asks it to (the renderer message `export`). */
export const SHEET_EXPORT_FORMATS = ["csv", "xlsx"] as const;
export type SheetExportFormat = (typeof SHEET_EXPORT_FORMATS)[number];

/**
 * CONTENT_ISOLATION. `origin`: each artifact is its own origin. `opaque`: artifact documents get an
 * opaque origin (CSP sandbox without allow-same-origin on every content response).
 */
export const CONTENT_ISOLATION_MODES = ["origin", "opaque"] as const;
export type ContentIsolation = (typeof CONTENT_ISOLATION_MODES)[number];

/**
 * The sandbox every artifact iframe uses. The frame's origin is the artifact's own content
 * subdomain, so allow-same-origin gives it that origin, never the app's (see DECISIONS.md).
 * Never add allow-top-navigation or allow-top-navigation-by-user-activation.
 */
export const ARTIFACT_IFRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";

/**
 * The iframe sandbox under opaque isolation: the same flags without allow-same-origin, matching
 * the CSP sandbox every content response carries in that mode, so both layers agree.
 */
export const ARTIFACT_IFRAME_SANDBOX_OPAQUE =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";

/** The iframe sandbox for an artifact frame on this instance. */
export function artifactIframeSandbox(isolation: ContentIsolation | undefined): string {
  return isolation === "opaque" ? ARTIFACT_IFRAME_SANDBOX_OPAQUE : ARTIFACT_IFRAME_SANDBOX;
}
