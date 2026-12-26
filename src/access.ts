/*
 * Who may call the admin API and page. They have no authentication, so without this any website
 * open in a developer's browser could read the specs and request log, or switch responses.
 * Node only. Mock routes are not restricted: apps on any origin must be able to call them.
 */
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";

/** `localhost`, `*.localhost` and loopback addresses, as `URL.hostname` spells them. */
function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "[::1]" ||
    (isIP(hostname) === 4 && hostname.startsWith("127."))
  );
}

function parse(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.hostname ? url : undefined;
  } catch {
    return undefined;
  }
}

const trimDot = (hostname: string) => hostname.replace(/\.$/, "");

/** `URL.origin` is "null" for schemes such as `chrome-extension:`, which would make them all equal. */
const originKey = (url: URL) => (url.origin === "null" ? `${url.protocol}//${url.host}` : url.origin);

const HINT = " To allow it, start swaggerizer with --allow-origin.";

/** HTTP/2 sends `:authority` in place of `Host`. */
function authorityOf(headers: IncomingHttpHeaders): string | undefined {
  const value = headers[":authority"] ?? headers.host;
  return typeof value === "string" ? value : undefined;
}

export interface AdminAccess {
  /** Why a request is refused, or undefined when it may proceed. */
  refusal: (method: string, headers: IncomingHttpHeaders) => string | undefined;
  /**
   * True when a GET that changes something may not have been meant: a browser followed a link from
   * another site, or did not say where the request came from. The user is asked first.
   */
  unconfirmed: (headers: IncomingHttpHeaders) => boolean;
}

/**
 * `allow` entries are origins (`https://app.example.test:3000`, matched exactly), hostnames
 * (`devbox`, any scheme and port) or `*`, which turns the checks off.
 */
export function createAdminAccess(allow: string[] = []): AdminAccess {
  if (!Array.isArray(allow)) throw new Error("allowOrigins must be an array of origins or hostnames.");
  const origins = new Set<string>();
  const trustedOriginHosts = new Set<string>();
  /** Names the server may be addressed by. */
  const serverHosts = new Set<string>();
  for (const raw of allow) {
    const entry = raw.trim();
    if (!entry || entry === "*") continue;
    const isOrigin = entry.includes("://");
    // A port or wildcard in a bare hostname would be dropped or never match, so say so instead.
    const unusable = entry.includes("*") || (!isOrigin && /(^[^:]+|\]):\d+$/.test(entry));
    const url = unusable ? undefined : parse(isOrigin ? entry : `http://${entry}`);
    if (!url) throw new Error(`Invalid allowed origin '${raw}': expected an origin such as http://devbox:3000, a hostname or '*'.`);
    serverHosts.add(trimDot(url.hostname));
    if (isOrigin) origins.add(originKey(url));
    else trustedOriginHosts.add(trimDot(url.hostname));
  }
  const anything = allow.some(entry => entry.trim() === "*");

  function refusal(method: string, headers: IncomingHttpHeaders): string | undefined {
    if (anything) return undefined;

    // A DNS name can be re-pointed at this machine, which makes a hostile page "same-origin". An IP
    // address cannot, so those are fine; any other name has to be listed.
    const authority = authorityOf(headers);
    const host = authority ? parse(`http://${authority}`) : undefined;
    if (authority) {
      const name = host && trimDot(host.hostname);
      if (!name || !(isLoopback(name) || isIP(name.replace(/^\[|\]$/g, "")) || serverHosts.has(name))) {
        return `Host '${authority}' is not allowed.${HINT}`;
      }
    }

    const origin = headers.origin;
    if (origin !== undefined) {
      const url = parse(origin);
      const allowed =
        url !== undefined &&
        // The admin page itself: same host and port, whatever scheme a TLS proxy put in front.
        (url.host === host?.host ||
          isLoopback(trimDot(url.hostname)) ||
          origins.has(originKey(url)) ||
          trustedOriginHosts.has(trimDot(url.hostname)));
      return allowed ? undefined : `Origin '${origin}' is not allowed.${HINT}`;
    }

    // `<img>`, `<script>` and iframes send no Origin, but browsers mark them as cross-site. A link
    // followed to a top-level page is still fine: switching by link is a documented feature.
    const topLevel = method === "GET" && headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document";
    if (headers["sec-fetch-site"] === "cross-site" && !topLevel) return "Cross-site requests are not allowed.";
    return undefined;
  }

  function unconfirmed(headers: IncomingHttpHeaders): boolean {
    if (anything || headers.origin !== undefined) return false;
    const site = headers["sec-fetch-site"];
    if (site !== undefined) return site === "cross-site";
    // Browsers leave Sec-Fetch out on plain HTTP away from localhost. curl and test runners are not
    // browsers, so they are not asked.
    return String(headers["user-agent"] ?? "").startsWith("Mozilla/");
  }

  return { refusal, unconfirmed };
}
