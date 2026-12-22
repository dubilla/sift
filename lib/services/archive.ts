import { db } from "@/db";
import { emails, activityLog } from "@/db/schema";
import { batchArchiveEmails } from "@/lib/services/gmail";
import { getValidAccessToken } from "@/lib/services/token";
import { and, eq, inArray, isNull } from "drizzle-orm";

/**
 * Archives the user's unarchived, non-deleted emails in the given threads and
 * returns how many there were (0 when none of the threads has any). The count
 * includes emails a concurrent request archived first: they are archived, so
 * the caller succeeded.
 *
 * Gmail goes first: if it or the token refresh throws, the error propagates and
 * nothing is written to the database.
 */
export async function archiveThreads(
  userId: string,
  threadIds: string[]
): Promise<number> {
  const threadEmails = await db
    .select({ id: emails.id, externalId: emails.externalId })
    .from(emails)
    .where(
      and(
        eq(emails.userId, userId),
        inArray(emails.threadId, threadIds),
        isNull(emails.archivedAt),
        isNull(emails.deletedAt)
      )
    );

  if (threadEmails.length === 0) return 0;

  const accessToken = await getValidAccessToken(userId);

  // One batch request: per-message calls trip Gmail's per-user concurrency
  // limit (429 RESOURCE_EXHAUSTED) on large threads.
  await batchArchiveEmails(
    accessToken,
    threadEmails.map((email) => email.externalId)
  );

  // The isNull check keeps the original archivedAt on rows that a concurrent
  // request archived during the Gmail call, and leaves logging them to it.
  const archived = await db
    .update(emails)
    .set({ archivedAt: new Date() })
    .where(
      and(
        inArray(
          emails.id,
          threadEmails.map((email) => email.id)
        ),
        isNull(emails.archivedAt)
      )
    )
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

  return threadEmails.length;
}
