import { db } from "@/db";
import { emails, activityLog } from "@/db/schema";
import { batchArchiveEmails, GMAIL_BATCH_SIZE } from "@/lib/services/gmail";
import { getValidAccessToken } from "@/lib/services/token";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";

// Postgres allows about 65k bind parameters per query.
const THREAD_LOOKUP_SIZE = 10_000;

export interface ArchiveResult {
  /** Emails Gmail confirmed as archived. */
  archivedCount: number;
  /** Threads whose emails were all archived. */
  archivedThreadCount: number;
  /** Threads with at least one email Gmail didn't archive. */
  failedThreadCount: number;
}

type InboxEmail = { id: string; externalId: string; threadId: string | null };

export interface ListedThread {
  threadId: string;
  /** The thread's latest unarchived email when the caller saw it. */
  latestEmailId: string;
}

export type ListedThreadOutcome =
  | { threadId: string; status: "not_found" }
  | {
      threadId: string;
      status: "archived" | "changed" | "failed";
      subject: string | null;
      /** False when every email was already archived or deleted beforehand. */
      wasInInbox: boolean;
    };

/**
 * Archives the user's unarchived, non-deleted emails in the given threads. All
 * counts are 0 when none of the threads has any. Counts include emails a
 * concurrent request archived first: they are archived, so the caller succeeded.
 *
 * Emails go to Gmail in batches, and each batch is written to the database only
 * once Gmail confirms it. A failed batch leaves its emails untouched and doesn't
 * stop the others. If every batch fails, or the token refresh throws, the error
 * propagates and nothing is written.
 */
export async function archiveThreads(
  userId: string,
  threadIds: string[]
): Promise<ArchiveResult> {
  const threadEmails = await findInboxEmails(userId, threadIds);

  if (threadEmails.length === 0) {
    return { archivedCount: 0, archivedThreadCount: 0, failedThreadCount: 0 };
  }

  const { archivedCount, failedThreadIds, firstError } = await archiveEmails(userId, threadEmails);
  if (archivedCount === 0) throw firstError;

  const threadCount = new Set(threadEmails.map((email) => email.threadId)).size;
  return {
    archivedCount,
    archivedThreadCount: threadCount - failedThreadIds.size,
    failedThreadCount: failedThreadIds.size,
  };
}

/**
 * Archives each thread only if its latest unarchived email is still the one the
 * caller saw, and reports what happened to each, in the order given. A thread
 * that Gmail doesn't fully archive is `failed`; only a token refresh or database
 * error throws.
 *
 * The check and the archive use the same rows, so an email that arrives in
 * between stays in the inbox.
 */
export async function archiveListedThreads(
  userId: string,
  listed: ListedThread[]
): Promise<ListedThreadOutcome[]> {
  const threadIds = listed.map((thread) => thread.threadId);
  // Same order as listThreads' latest email, so ties on date resolve alike.
  const rows = await db
    .select({
      id: emails.id,
      externalId: emails.externalId,
      threadId: emails.threadId,
      subject: emails.subject,
      archivedAt: emails.archivedAt,
      deletedAt: emails.deletedAt,
    })
    .from(emails)
    .where(and(eq(emails.userId, userId), inArray(emails.threadId, threadIds)))
    .orderBy(desc(emails.date), desc(emails.id));

  const threads = listed.map(({ threadId, latestEmailId }) => {
    const all = rows.filter((row) => row.threadId === threadId);
    const inbox = all.filter((row) => !row.archivedAt && !row.deletedAt);
    return { threadId, all, inbox, unchanged: inbox[0]?.id === latestEmailId };
  });

  const toArchive = threads.flatMap((thread) => (thread.unchanged ? thread.inbox : []));
  const failedThreadIds =
    toArchive.length > 0
      ? (await archiveEmails(userId, toArchive)).failedThreadIds
      : new Set<string | null>();

  return threads.map(({ threadId, all, inbox, unchanged }) => {
    if (all.length === 0) return { threadId, status: "not_found" };
    const status = !unchanged ? "changed" : failedThreadIds.has(threadId) ? "failed" : "archived";
    return {
      threadId,
      status,
      subject: (inbox[0] ?? all[0]).subject,
      wasInInbox: inbox.length > 0,
    };
  });
}

/** Archives the emails batch by batch, first in Gmail, then in the database. */
async function archiveEmails(userId: string, threadEmails: InboxEmail[]) {
  const accessToken = await getValidAccessToken(userId);

  const failedThreadIds = new Set<string | null>();
  let archivedCount = 0;
  let firstError: unknown;

  // Batches run one at a time: parallel or per-message calls trip Gmail's
  // per-user concurrency limit (429 RESOURCE_EXHAUSTED).
  for (let i = 0; i < threadEmails.length; i += GMAIL_BATCH_SIZE) {
    const batch = threadEmails.slice(i, i + GMAIL_BATCH_SIZE);

    try {
      await batchArchiveEmails(
        accessToken,
        batch.map((email) => email.externalId)
      );
    } catch (error) {
      console.error(`Gmail failed to archive a batch of ${batch.length} emails:`, error);
      firstError ??= error;
      batch.forEach((email) => failedThreadIds.add(email.threadId));
      continue;
    }

    await markArchived(
      userId,
      batch.map((email) => email.id)
    );
    archivedCount += batch.length;
  }

  return { archivedCount, failedThreadIds, firstError };
}

async function findInboxEmails(userId: string, threadIds: string[]) {
  const found: InboxEmail[] = [];

  for (let i = 0; i < threadIds.length; i += THREAD_LOOKUP_SIZE) {
    const rows = await db
      .select({ id: emails.id, externalId: emails.externalId, threadId: emails.threadId })
      .from(emails)
      .where(
        and(
          eq(emails.userId, userId),
          inArray(emails.threadId, threadIds.slice(i, i + THREAD_LOOKUP_SIZE)),
          isNull(emails.archivedAt),
          isNull(emails.deletedAt)
        )
      );
    for (const row of rows) found.push(row);
  }

  return found;
}

async function markArchived(userId: string, emailIds: string[]) {
  // The isNull check keeps the original archivedAt on rows that a concurrent
  // request archived during the Gmail call, and leaves logging them to it.
  const archived = await db
    .update(emails)
    .set({ archivedAt: new Date() })
    .where(and(inArray(emails.id, emailIds), isNull(emails.archivedAt)))
    .returning({ id: emails.id });

  if (archived.length > 0) {
    await db.insert(activityLog).values(
      archived.map((email) => ({
        id: crypto.randomUUID(),
        userId,
        action: "archive" as const,
        emailId: email.id,
      }))
    );
  }
}
