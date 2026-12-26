import {
  isClickRedirect,
  isReadableUrl,
  resolveDestination,
  stripTrackingParams,
} from "@/lib/utils/email-links";

const MAX_HOPS = 5;
const TIMEOUT_MS = 8_000;

async function nextHop(url: URL, signal: AbortSignal): Promise<URL | null> {
  try {
    const response = await fetch(url, { redirect: "manual", signal });
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) {
      return null;
    }
    return resolveDestination(new URL(location, url).href);
  } catch {
    return null;
  }
}

/**
 * The article a link leads to. Follows known click trackers and returns any
 * other URL unchanged. Null when the tracker doesn't lead to an article.
 *
 * This registers a click with the sender, so call it only when the user acts on
 * the link. Only click tracker URLs are requested, never the address they
 * redirect to, so an email can't point the server at an arbitrary host.
 */
export async function resolveArticleUrl(href: string): Promise<string | null> {
  let url: URL | null = new URL(href);
  if (!isClickRedirect(url)) return href;

  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let hop = 0; url && isClickRedirect(url) && hop < MAX_HOPS; hop++) {
    url = await nextHop(url, signal);
  }

  if (!url || !isReadableUrl(url)) return null;
  stripTrackingParams(url);
  return url.href;
}
