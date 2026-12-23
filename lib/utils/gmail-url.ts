/**
 * `view` is the Gmail list the link opens in. "all" also finds mail that has
 * left the inbox, so use it for links that outlive the inbox view.
 */
export function buildGmailThreadUrl(
  threadId: string,
  userEmail: string,
  view: "inbox" | "all" = "inbox"
): string {
  const base = "https://mail.google.com/mail/";
  const auth = userEmail ? `?authuser=${encodeURIComponent(userEmail)}` : "";
  return `${base}${auth}#${view}/${threadId}`;
}
