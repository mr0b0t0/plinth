// What the app's frame shows when a content request has no valid pass (content/serve.ts). Static
// text Plinth wrote: no artifact data, no script, and nothing from the request.

export type NoPassReason =
  /** The browser sent no content cookie: it refused the one the enter exchange had just set. */
  | "blocked"
  /** It sent one that is out of date, or from before an access change. */
  | "expired";

const COPY: Record<NoPassReason, { title: string; lead: string }> = {
  blocked: {
    title: "Your browser blocked this page",
    lead: "It did not send the cookie Plinth needs to show it. Reload the page. If you see this again, open the link in Chrome or Edge on a computer, or update Safari (on iPhone and iPad, update iOS).",
  },
  expired: {
    title: "Your access to this artifact expired",
    lead: "Reload the page to continue.",
  },
};

/** The page, in the app's colours (apps/web/src/styles/tokens.css); it follows the system theme. */
export function noPassHtml(reason: NoPassReason): string {
  const { title, lead } = COPY[reason];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>
:root { --wall: #f7f6f3; --ink: #1b1a17; --muted: #66635d; }
@media (prefers-color-scheme: dark) {
  :root { --wall: #0f1012; --ink: #ecebe7; --muted: #9a978f; }
}
body {
  box-sizing: border-box; min-height: 100vh; margin: 0; padding: 24px;
  display: grid; place-content: center; justify-items: center; text-align: center;
  background: var(--wall); color: var(--ink);
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
}
h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.3; font-weight: 600; text-wrap: balance; }
p { margin: 0; max-width: 46ch; color: var(--muted); text-wrap: pretty; }
</style>
</head>
<body>
<h1>${title}</h1>
<p>${lead}</p>
</body>
</html>
`;
}
