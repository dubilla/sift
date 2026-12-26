export interface EmailLink {
  url: string;
  title: string;
  /** The URL is a click tracker's, and hides where it leads. */
  tracked?: true;
  /** The tracker only redirects browsers, so the server can't save the link. */
  openOnly?: true;
}

// Links to these are only kept when the real destination can be read out of
// the URL itself.
const DECODE_ONLY_DOMAINS = [
  "awstrack.me",
  "convertkit-mail.com",
  "convertkit-mail2.com",
  "convertkit-mail4.com",
  "doubleclick.net",
  "google-analytics.com",
  "googleadservices.com",
  "hubspotemail.net",
  "liveintent.com",
  "safelinks.protection.outlook.com",
];

const KLAVIYO_CLICK = /^\/(l|ls\/click|ss\/c)(\/|$)/;

// Newsletter providers' click redirectors, with the paths that carry clicks.
// Their other paths include one-click unsubscribe and profile pages. The server
// requests matching URLs when a link is saved, so only list hosts whose DNS the
// provider controls.
const CLICK_REDIRECTORS: Record<string, RegExp> = {
  "customeriomail.com": /^\/e\/c\//,
  "exct.net": /^\/$/,
  "hubspotlinks.com": /^\/(Ctc|e[23]t)\/|^\/events\/public\/.+\/tc\//i,
  "klclick.com": KLAVIYO_CLICK,
  "klclick1.com": KLAVIYO_CLICK,
  "klclick2.com": KLAVIYO_CLICK,
  "klclick3.com": KLAVIYO_CLICK,
  "link.mail.beehiiv.com": /^\/(ss\/c|ls\/click|v1\/c)(\/|$)/,
  "list-manage.com": /^\/track\/click$/,
  "mailgun.org": /^\/c\//,
  "mandrillapp.com": /^\/track\/click(\/|$)/,
  "mjt.lu": /^\/lnk\//,
  "rs6.net": /^\/tn\.jsp$/,
  "sendgrid.net": /^\/((ls|wf)\/click$|ss\/c\/)/,
  "sparkpostmail.com": /^\/f\/a\//,
};

// Click redirectors that answer servers with a bot challenge.
const BROWSER_ONLY_REDIRECTORS = ["link.mail.beehiiv.com"];

const TRACKER_DOMAINS = [
  ...DECODE_ONLY_DOMAINS,
  ...Object.keys(CLICK_REDIRECTORS),
];

const DESTINATION_PARAMS = ["url", "u", "q", "target", "redirect", "dest"];

const TRACKING_PARAMS =
  /^(utm_.+|mc_cid|mc_eid|fbclid|gclid|_hsenc|_hsmi|mkt_tok|ck_subscriber_id|vero_id|vero_conv|_kx|_bhlid)$/i;

const SHARE_LINKS =
  /^(www\.)?(facebook\.com\/(sharer|share\.php|dialog\/share)|(twitter|x)\.com\/(intent|share)\b|linkedin\.com\/(sharing|shareArticle)|reddit\.com\/submit|t\.me\/share|api\.whatsapp\.com\/send|wa\.me\/\?text)/i;

const ASSET_PATH = /\.(png|jpe?g|gif|webp|svg|ico|css)$/i;

const OPT_OUT_SEGMENT =
  /^(unsubscribe|unsub|opt-?out|(manage|email|update|subscription|notification)[-_]?(preferences|subscriptions?|settings))$/i;

const OPT_OUT_TEXT =
  /^((click )?here to |to )?(unsubscribe|opt[- ]?out)\b|^(manage|update|change|edit) (your |my )?((email|subscription|notification|newsletter) )*(preferences|settings|subscriptions?)\b/i;

const BOILERPLATE_TEXT =
  /^(view|read|open|see) (this |the |it )?((email|message|newsletter|post|issue) )?(in|on) (your |a |the )?(web ?)?browser\b|^(view|read) online$|^(privacy|cookie) (policy|notice)$|^terms( (of|and|&) .+)?$/i;

const GENERIC_TITLE =
  /^(((click|read|learn|see|view|find out) )?(here|more|now|it|online)|(read|view)( the)?( full)? (article|story|post)|(continue|keep) reading)\W*$/i;

// Share and social buttons, which a tracker URL hides from SHARE_LINKS.
const SOCIAL_TEXT =
  /^((share|tweet|forward|follow|like)( (this|it|us|me|on|to|with|via|a|friend))* ?)?(facebook|twitter|x|linkedin|instagram|youtube|threads|tiktok|pinterest|whatsapp|reddit|bluesky|mastodon)?( (icon|logo))?$/i;

const DECORATIVE_ALT = /^(image|photo|picture|banner|header)$|\b(logo|icon)$/i;

function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function decodeBase64Url(value: string): string {
  try {
    return atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return "";
  }
}

function decodePercent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function matchesDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function isTracker(url: URL): boolean {
  return TRACKER_DOMAINS.some((domain) => matchesDomain(url.hostname, domain));
}

/** Whether this is a known provider's click link, whose URL hides its destination. */
export function isClickRedirect(url: URL): boolean {
  return (
    url.port === "" &&
    Object.entries(CLICK_REDIRECTORS).some(
      ([domain, clickPath]) =>
        matchesDomain(url.hostname, domain) && clickPath.test(url.pathname)
    )
  );
}

function substackDestination(url: URL): URL | null {
  // /redirect/2/<base64url JSON with the destination in "e">.<signature>
  const payload = url.pathname.match(/^\/redirect\/2\/([^./]+)/);
  if (!payload) return null;
  try {
    const { e } = JSON.parse(decodeBase64Url(payload[1]));
    return typeof e === "string" ? parseHttpUrl(e) : null;
  } catch {
    return null;
  }
}

function embeddedDestination(url: URL): URL | null {
  // Amazon SES: /CL0/https:%2F%2Fexample.com%2Fpost/1/...
  const ses = url.pathname.match(/^\/C?L0\/(https?:[^/]+)/i);
  if (ses) return parseHttpUrl(decodePercent(ses[1]));

  if (matchesDomain(url.hostname, "substack.com")) {
    return substackDestination(url);
  }

  const isGoogleRedirect =
    /^(www\.)?google\.com$/.test(url.hostname) && url.pathname === "/url";
  if (!isTracker(url) && !isGoogleRedirect) return null;

  for (const param of DESTINATION_PARAMS) {
    const destination = parseHttpUrl(url.searchParams.get(param) ?? "");
    if (destination) return destination;
  }

  // ConvertKit: a path segment is the base64-encoded destination ("aHR0c" = "http")
  const encoded = url.pathname.split("/").find((s) => s.startsWith("aHR0c"));
  return encoded ? parseHttpUrl(decodeBase64Url(decodePercent(encoded))) : null;
}

/** The URL a link leads to, as far as the link itself reveals it. */
export function resolveDestination(href: string): URL | null {
  let url = parseHttpUrl(href);
  for (let depth = 0; url && depth < 3; depth++) {
    const destination = embeddedDestination(url);
    if (!destination) break;
    url = destination;
  }
  return url;
}

export function stripTrackingParams(url: URL): void {
  const tracking = Array.from(url.searchParams.keys()).filter((key) =>
    TRACKING_PARAMS.test(key)
  );
  tracking.forEach((key) => url.searchParams.delete(key));
}

function canonicalKey(url: URL): string {
  const params = new URLSearchParams(url.search);
  params.sort();
  const host = url.host.replace(/^www\./, "");
  return `${host}${url.pathname.replace(/\/+$/, "")}?${params}`;
}

function isOptOutUrl(url: URL): boolean {
  return (
    url.pathname.split("/").some((segment) => OPT_OUT_SEGMENT.test(segment)) ||
    Array.from(url.searchParams).some(
      ([key, value]) => OPT_OUT_SEGMENT.test(key) || OPT_OUT_SEGMENT.test(value)
    )
  );
}

/** Whether a URL could be an article, not a tracker, opt-out, share or asset link. */
export function isReadableUrl(url: URL): boolean {
  return (
    !isTracker(url) &&
    !isOptOutUrl(url) &&
    !SHARE_LINKS.test(`${url.hostname}${url.pathname}${url.search}`) &&
    !ASSET_PATH.test(url.pathname)
  );
}

function normalizeText(text: string | null | undefined): string {
  return (text ?? "")
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isInFooter(anchor: Element): boolean {
  let el: Element | null = anchor;
  while (el && !/^(body|html)$/i.test(el.tagName)) {
    if (
      /^footer$/i.test(el.tagName) ||
      /footer/i.test(`${el.id} ${el.getAttribute("class") ?? ""}`)
    ) {
      return true;
    }
    el = el.parentElement;
  }
  return false;
}

function isOptOutSentence(anchor: Element, text: string): boolean {
  // "To unsubscribe, click <a>here</a>"
  if (!/^(click )?(here|this link)\W*$/i.test(text)) return false;
  const sentence = normalizeText(anchor.parentElement?.textContent);
  return (
    sentence.length < 200 &&
    /unsubscribe|opt[- ]?out|preferences/i.test(sentence)
  );
}

/**
 * A title for a link whose URL says nothing about it. "Read more" takes the
 * heading above it. Empty when nothing describes the link.
 */
function trackedTitle(text: string, alt: string, heading: string): string {
  const title = text || (DECORATIVE_ALT.test(alt) ? "" : alt);
  if (
    SOCIAL_TEXT.test(title) ||
    OPT_OUT_TEXT.test(title) ||
    BOILERPLATE_TEXT.test(title)
  ) {
    return "";
  }
  return GENERIC_TITLE.test(title) ? heading : title;
}

function displayUrl(value: string): string {
  const url = new URL(value);
  return `${url.hostname.replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * Readable links in an email's HTML body, in document order. Drops
 * unsubscribe, share, asset, footer and ad links, and collapses links that
 * point at the same page. Click tracker links that hide their destination are
 * marked `tracked`, and collapse by title too, since each copy of a link can
 * get its own URL. Needs a DOM, so browser only.
 */
export function extractEmailLinks(html: string): EmailLink[] {
  if (!html || typeof DOMParser === "undefined") return [];

  const doc = new DOMParser().parseFromString(html, "text/html");
  const links = new Map<string, EmailLink>();

  let heading = "";

  for (const el of Array.from(
    doc.querySelectorAll("h1, h2, h3, h4, h5, h6, a[href]")
  )) {
    if (!el.matches("a")) {
      heading = normalizeText(el.textContent) || heading;
      continue;
    }

    const url = resolveDestination(el.getAttribute("href") ?? "");
    if (!url) continue;
    const tracked = isClickRedirect(url);
    if (!tracked && !isReadableUrl(url)) continue;

    const text = normalizeText(el.textContent);
    if (OPT_OUT_TEXT.test(text) || BOILERPLATE_TEXT.test(text)) continue;
    if (isOptOutSentence(el, text) || isInFooter(el)) continue;

    const alt = normalizeText(
      el.querySelector("img[alt]")?.getAttribute("alt")
    );

    if (tracked) {
      const title = trackedTitle(text, alt, heading);
      const key = canonicalKey(url);
      const isListed = Array.from(links.values()).some(
        (link) => link.title.toLowerCase() === title.toLowerCase()
      );
      if (title && !isListed && !links.has(key)) {
        const openOnly = BROWSER_ONLY_REDIRECTORS.some((domain) =>
          matchesDomain(url.hostname, domain)
        );
        links.set(key, {
          url: url.href,
          title,
          tracked,
          ...(openOnly && { openOnly }),
        });
      }
      continue;
    }

    stripTrackingParams(url);
    const title = text || alt;
    const key = canonicalKey(url);
    const existing = links.get(key);

    if (!existing) {
      links.set(key, { url: url.href, title });
    } else if (
      title &&
      (!existing.title ||
        (GENERIC_TITLE.test(existing.title) && !GENERIC_TITLE.test(title)))
    ) {
      existing.title = title;
    }
  }

  return Array.from(links.values()).map((link) => ({
    ...link,
    title: link.title || displayUrl(link.url),
  }));
}
