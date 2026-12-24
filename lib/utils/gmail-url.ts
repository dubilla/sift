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

export function buildGmailComposeUrl(
  message: { to: string; subject: string; body: string },
  userEmail: string
): string {
  const params = new URLSearchParams({ view: "cm", fs: "1", to: message.to });
  if (userEmail) params.set("authuser", userEmail);
  if (message.subject) params.set("su", message.subject);
  if (message.body) params.set("body", message.body);
  return `https://mail.google.com/mail/?${params}`;
}
