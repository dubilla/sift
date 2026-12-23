import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/db";
import { activityLog, emails, readerSettings } from "@/db/schema";
import { isReauthRequired } from "@/lib/api/token-error";
import { getFullEmail } from "@/lib/services/gmail";
import {
  PROVIDER_TIMEOUT_MS,
  ProviderRateLimitedError,
  ProviderUnauthorizedError,
} from "@/lib/services/provider-error";
import {
  type SavedReaderDocument,
  saveToReader,
  type SaveToReaderParams,
} from "@/lib/services/reader";
import { getValidAccessTokenForProvider } from "@/lib/services/token";
import { parseFromHeader } from "@/lib/utils/email";

// The last email to start can still take one Gmail and one Reader timeout, and
// the MCP route has 60 seconds in all.
const BATCH_BUDGET_MS = 25_000;

export class ReaderNotConnectedError extends Error {}

/** Reader rejected the saved token before anything was saved. */
export class ReaderTokenRejectedError extends Error {}

/** Google rejected Sift's access before anything was saved. */
export class GoogleAccessExpiredError extends Error {}

type StoredEmail = typeof emails.$inferSelect;

export type ReaderSaveFailure =
  | "gmail_error"
  | "reader_error"
  | "rate_limited"
  | "out_of_time"
  | "google_expired"
  | "reader_token_rejected";

export type ReaderSaveOutcome =
  | { emailId: string; status: "not_found" }
  | { emailId: string; status: "saved"; subject: string | null; url: string; alreadySaved: boolean }
  | {
      emailId: string;
      status: "failed";
      subject: string | null;
      cause: ReaderSaveFailure;
      retryAfterSeconds?: number;
    };

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function buildReaderDocument(
  googleToken: string,
  email: StoredEmail
): Promise<SaveToReaderParams> {
  const fullEmail = await getFullEmail(googleToken, email.externalId, {
    timeout: PROVIDER_TIMEOUT_MS,
  });

  const { email: senderEmail } = parseFromHeader(email.from);
  const senderDomain = senderEmail.includes("@") ? senderEmail.split("@")[1] : null;
  const threadRef = email.threadId || email.externalId;

  return {
    url: `https://mail.google.com/mail/u/0/#all/${threadRef}`,
    html: fullEmail.bodyHtml
      ? fullEmail.bodyHtml
      : fullEmail.bodyText
        ? `<pre>${escapeHtml(fullEmail.bodyText)}</pre>`
        : undefined,
    title: email.subject || "(no subject)",
    tags: senderDomain ? [senderDomain] : undefined,
    location: "new",
  };
}

async function logSave(userId: string, emailId: string) {
  await db.insert(activityLog).values({
    id: crypto.randomUUID(),
    userId,
    action: "save_to_reader",
    emailId,
  });
}

/** Saves one whole email to Reader. The caller has checked that it belongs to the user. */
export async function saveEmailToReader(
  readerToken: string,
  userId: string,
  email: StoredEmail
): Promise<SavedReaderDocument> {
  const googleToken = await getValidAccessTokenForProvider(userId, "google");
  const document = await buildReaderDocument(googleToken, email);
  const saved = await saveToReader(readerToken, document);
  await logSave(userId, email.id);
  return saved;
}

function isGoogleUnauthorized(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, status, response } = error as {
    code?: unknown;
    status?: unknown;
    response?: { status?: unknown };
  };
  return [code, status, response?.status].some((value) => Number(value) === 401);
}

async function getGoogleToken(userId: string): Promise<string> {
  try {
    return await getValidAccessTokenForProvider(userId, "google");
  } catch (error) {
    if (isReauthRequired(error)) throw new GoogleAccessExpiredError();
    throw error;
  }
}

type SendFailure = { ok: false; cause: ReaderSaveFailure; retryAfterSeconds?: number };
type SendResult = { ok: true; document: SavedReaderDocument } | SendFailure;

/** Sends to Reader, waiting out its rate limit when that fits before `deadline`. */
async function sendToReader(
  readerToken: string,
  document: SaveToReaderParams,
  deadline: number
): Promise<SendResult> {
  while (true) {
    try {
      return { ok: true, document: await saveToReader(readerToken, document) };
    } catch (error) {
      if (error instanceof ProviderUnauthorizedError) {
        return { ok: false, cause: "reader_token_rejected" };
      }
      if (!(error instanceof ProviderRateLimitedError)) {
        console.error("Error saving email to Reader:", error);
        return { ok: false, cause: "reader_error" };
      }
      const { retryAfterMs } = error;
      if (Date.now() + retryAfterMs > deadline) {
        return {
          ok: false,
          cause: "rate_limited",
          retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        };
      }
      await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
    }
  }
}

async function fetchAndSend(
  tokens: { google: string; reader: string },
  email: StoredEmail,
  deadline: number
): Promise<SendResult> {
  let document: SaveToReaderParams;
  try {
    document = await buildReaderDocument(tokens.google, email);
  } catch (error) {
    return { ok: false, cause: isGoogleUnauthorized(error) ? "google_expired" : "gmail_error" };
  }
  return sendToReader(tokens.reader, document, deadline);
}

/** Causes that would fail every later email in the batch the same way. */
const BATCH_ENDING_CAUSES: ReaderSaveFailure[] = [
  "rate_limited",
  "google_expired",
  "reader_token_rejected",
];

/**
 * Saves the given emails to Reader one at a time, and reports on each in order.
 * Emails that aren't the user's, or are deleted, come back as `not_found`.
 */
export async function saveEmailsToReader(
  userId: string,
  emailIds: string[]
): Promise<ReaderSaveOutcome[]> {
  const deadline = Date.now() + BATCH_BUDGET_MS;

  const [settings] = await db
    .select()
    .from(readerSettings)
    .where(eq(readerSettings.userId, userId))
    .limit(1);
  if (!settings) throw new ReaderNotConnectedError();

  const owned = await db
    .select()
    .from(emails)
    .where(
      and(inArray(emails.id, emailIds), eq(emails.userId, userId), isNull(emails.deletedAt))
    );
  if (owned.length === 0) {
    return emailIds.map((emailId) => ({ emailId, status: "not_found" }));
  }

  const tokens = { google: await getGoogleToken(userId), reader: settings.accessToken };
  const emailsById = new Map(owned.map((email) => [email.id, email]));
  const outcomes: ReaderSaveOutcome[] = [];
  let ended: SendFailure | null = null;

  for (const emailId of emailIds) {
    const email = emailsById.get(emailId);
    if (!email) {
      outcomes.push({ emailId, status: "not_found" });
      continue;
    }
    if (!ended && Date.now() > deadline) ended = { ok: false, cause: "out_of_time" };

    const result: SendResult = ended ?? (await fetchAndSend(tokens, email, deadline));
    if (result.ok) {
      await logSave(userId, emailId);
      outcomes.push({
        emailId,
        status: "saved",
        subject: email.subject,
        url: result.document.url,
        alreadySaved: result.document.alreadySaved ?? false,
      });
      continue;
    }

    if (BATCH_ENDING_CAUSES.includes(result.cause)) ended = result;
    if (!outcomes.some(({ status }) => status === "saved")) {
      if (result.cause === "google_expired") throw new GoogleAccessExpiredError();
      if (result.cause === "reader_token_rejected") throw new ReaderTokenRejectedError();
    }
    outcomes.push({
      emailId,
      status: "failed",
      subject: email.subject,
      cause: result.cause,
      retryAfterSeconds: result.retryAfterSeconds,
    });
  }

  return outcomes;
}
