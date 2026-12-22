export interface EmailLink {
  url: string;
  title: string;
}

// Click redirectors, ad servers and analytics hosts. Links to these are only
// kept when the real destination can be read out of the URL itself.
const TRACKER_DOMAINS = [
  "awstrack.me",
  "convertkit-mail.com",
  "convertkit-mail2.com",
  "convertkit-mail4.com",
  "customeriomail.com",
  "doubleclick.net",
  "exct.net",
  "google-analytics.com",
  "googleadservices.com",
  "hubspotemail.net",
  "hubspotlinks.com",
  "klclick.com",
  "klclick1.com",
  "klclick2.com",
  "klclick3.com",
  "link.mail.beehiiv.com",
  "list-manage.com",
  "liveintent.com",
  "mailgun.org",
  "mandrillapp.com",
  "mjt.lu",
  "rs6.net",
  "safelinks.protection.outlook.com",
  "sendgrid.net",
  "sparkpostmail.com",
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

function resolveDestination(href: string): URL | null {
  let url = parseHttpUrl(href);
  for (let depth = 0; url && depth < 3; depth++) {
    const destination = embeddedDestination(url);
    if (!destination) break;
    url = destination;
  }
  return url;
}

function stripTrackingParams(url: URL): void {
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

function displayUrl(value: string): string {
  const url = new URL(value);
  return `${url.hostname.replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * Readable links in an email's HTML body, in document order. Drops
 * unsubscribe, share, asset, footer and opaque tracker links, and collapses
 * links that point at the same page. Needs a DOM, so browser only.
 */
export function extractEmailLinks(html: string): EmailLink[] {
  if (!html || typeof DOMParser === "undefined") return [];

  const doc = new DOMParser().parseFromString(html, "text/html");
  const links = new Map<string, EmailLink>();

  for (const anchor of Array.from(doc.querySelectorAll("a[href]"))) {
    const url = resolveDestination(anchor.getAttribute("href") ?? "");
    if (!url || isTracker(url) || isOptOutUrl(url)) continue;
    if (SHARE_LINKS.test(`${url.hostname}${url.pathname}${url.search}`)) continue;
    if (ASSET_PATH.test(url.pathname)) continue;

    const text = normalizeText(anchor.textContent);
    if (OPT_OUT_TEXT.test(text) || BOILERPLATE_TEXT.test(text)) continue;
    if (isOptOutSentence(anchor, text) || isInFooter(anchor)) continue;

    stripTrackingParams(url);
    const title =
      text ||
      normalizeText(anchor.querySelector("img[alt]")?.getAttribute("alt"));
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

  return Array.from(links.values()).map(({ url, title }) => ({
    url,
    title: title || displayUrl(url),
  }));
}
