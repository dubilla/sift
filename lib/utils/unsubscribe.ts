import { buildGmailComposeUrl } from "@/lib/utils/gmail-url";

export interface UnsubscribeTarget {
  kind: "page" | "email";
  href: string;
}

/**
 * Where to send the user to unsubscribe: the sender's page, or for a mailto link
 * a prefilled Gmail compose window. The link comes from the sender, so the user
 * sees the message before anything is sent. Null when there's nothing to open.
 */
export function getUnsubscribeTarget(
  unsubscribeUrl: string | null,
  userEmail: string
): UnsubscribeTarget | null {
  if (!unsubscribeUrl) return null;

  if (/^https?:\/\//i.test(unsubscribeUrl)) {
    return { kind: "page", href: unsubscribeUrl };
  }

  if (/^mailto:/i.test(unsubscribeUrl)) {
    const message = parseMailto(unsubscribeUrl);
    return message.to ? { kind: "email", href: buildGmailComposeUrl(message, userEmail) } : null;
  }

  return null;
}

function parseMailto(url: string) {
  const [address, query] = splitOnce(url.slice("mailto:".length), "?");
  const fields = new Map(
    query.split("&").map((field) => {
      const [name, value] = splitOnce(field, "=");
      return [name.toLowerCase(), decode(value)];
    })
  );
  return {
    to: decode(address).split(/[,;]/)[0].trim(),
    subject: fields.get("subject") ?? "",
    body: fields.get("body") ?? "",
  };
}

function splitOnce(text: string, separator: string): [string, string] {
  const index = text.indexOf(separator);
  return index === -1 ? [text, ""] : [text.slice(0, index), text.slice(index + 1)];
}

/** Unlike URLSearchParams, keeps "+" as is: in a mailto link it isn't a space. */
function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
