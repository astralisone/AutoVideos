import type { YtdlpHealth } from "./types";

const OUTDATED_DAYS = 90;

export type ErrorKind = "auth" | "noformats" | "cookies" | "unsupported" | "missing" | "other";

export interface HintContext {
  /** Host of the failing item, e.g. "example.com". */
  host?: string;
  /** Browser whose login session is passed to yt-dlp, if enabled. */
  cookieBrowser?: string;
}

export function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

/** Classify a yt-dlp failure. Site-agnostic: works from yt-dlp's own wording. */
export function classifyError(error: string): ErrorKind {
  if (/could not run yt-dlp/i.test(error)) return "missing";
  if (/cookies?.{0,40}(database|keyring|decrypt|not found|could not)|could not (find|read|copy).{0,40}cookie/i.test(error)) {
    return "cookies";
  }
  if (/log ?in|sign ?in|age[- ]?(verif|restrict|gate)|confirm your age|private video|members[- ]only|premium|subscribers|authenticat|requires (an )?account|\b40[13]\b|cloudflare|impersonat/i.test(error)) {
    return "auth";
  }
  if (/no video formats found/i.test(error)) return "noformats";
  if (/unsupported url/i.test(error)) return "unsupported";
  return "other";
}

const site = (c: HintContext) => c.host ?? "this site";

/** Actionable advice for a failure, or undefined when there is nothing useful to add. */
export function errorHint(error: string, ctx: HintContext = {}): string | undefined {
  const kind = classifyError(error);
  const b = ctx.cookieBrowser;
  switch (kind) {
    case "auth":
    case "noformats": {
      const lead =
        kind === "auth"
          ? `${site(ctx)} requires an authenticated account (logged in, and age-verified if the media is restricted).`
          : `${site(ctx)} returned no playable stream. Common causes: it needs a logged-in, age-verified account, or yt-dlp's extractor for it is out of date.`;
      return b
        ? `${lead} Using your ${b} login; log in to ${site(ctx)} in ${b}, then Retry.`
        : `${lead} Log in at ${site(ctx)} in your browser, pick that browser under Settings → Browser login, then Retry.`;
    }
    case "cookies":
      return `Could not read the ${b ?? "browser"} login session. Close that browser or pick another under Settings → Browser login.`;
    case "unsupported":
      return "yt-dlp doesn't support this site; try the direct video file URL.";
    case "missing":
      return "Install yt-dlp and make sure it is on PATH.";
    default:
      return undefined;
  }
}

export function healthWarning(h: YtdlpHealth): string | undefined {
  const issues: string[] = [];
  if (h.age_days !== null && h.age_days > OUTDATED_DAYS) issues.push(`yt-dlp ${h.version} is ${h.age_days} days old`);
  if (!h.impersonation) issues.push("curl_cffi impersonation is unavailable");
  return issues.length
    ? `${issues.join("; ")}. Some sites will fail: sudo pacman -Syu yt-dlp python-curl_cffi`
    : undefined;
}
