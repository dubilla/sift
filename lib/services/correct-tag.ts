import { db } from "@/db";
import { classificationCorrections, emails, emailTags, tags } from "@/db/schema";
import type { ListedThread } from "@/lib/services/archive";
import { CONFIDENCE_THRESHOLD } from "@/lib/services/classifier";
import { areSimilar, extractEmailAddress, SIMILARITY_THRESHOLD } from "@/lib/services/similarity";
import { and, asc, desc, eq, gte, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm";

type Email = typeof emails.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type CorrectableTag = { id: string; name: string };

export type ThreadCorrection =
  | { status: "not_found" }
  | {
      status: "changed";
      subject: string | null;
      /** False when every email was already archived or deleted beforehand. */
      wasInInbox: boolean;
    }
  | {
      status: "corrected";
      /** The email the caller saw as the thread's latest. */
      email: Email;
      /** The tag that email showed before, or null if it showed none. */
      oldTag: string | null;
      updatedIds: string[];
    };

const USER_CORRECTION = { source: "user", confidence: 1.0, appliedToSimilar: false };
const SIMILAR_CORRECTION = { source: "pattern", confidence: 0.9, appliedToSimilar: true };

/** Every tag an email can be corrected to, in display order. */
export function listCorrectableTags(): Promise<CorrectableTag[]> {
  return db
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .orderBy(asc(tags.sortOrder), asc(tags.name));
}

/** Re-tags only this email. */
export async function correctEmail(userId: string, emailId: string, newTagId: string) {
  await db.transaction(async (tx) => {
    const locked = await lockEmails(tx, userId, eq(emails.id, emailId));
    await retagEmails(tx, userId, locked, newTagId, USER_CORRECTION);
  });
}

/**
 * Re-tags the email and every other unarchived, non-deleted email in its thread.
 * Returns the ids of the emails updated.
 */
export async function correctThread(
  userId: string,
  email: Pick<Email, "id" | "threadId">,
  newTagId: string
): Promise<string[]> {
  return db.transaction(async (tx) => {
    const locked = await lockEmails(
      tx,
      userId,
      or(eq(emails.id, email.id), email.threadId ? inInbox(email.threadId) : undefined)
    );
    await retagEmails(tx, userId, locked, newTagId, USER_CORRECTION);
    return locked.map((row) => row.id);
  });
}

/**
 * Re-tags the thread's unarchived, non-deleted emails, only if the latest of
 * them is still the one the caller saw.
 */
export async function correctListedThread(
  userId: string,
  { threadId, latestEmailId }: ListedThread,
  newTagId: string
): Promise<ThreadCorrection> {
  return db.transaction(async (tx) => {
    const locked = await lockEmails(tx, userId, inInbox(threadId));

    // Same order as listThreads' latest email, so ties on date resolve alike.
    const thread = await tx
      .select({
        id: emails.id,
        subject: emails.subject,
        archivedAt: emails.archivedAt,
        deletedAt: emails.deletedAt,
      })
      .from(emails)
      .where(and(eq(emails.userId, userId), eq(emails.threadId, threadId)))
      .orderBy(desc(emails.date), desc(emails.id));
    if (thread.length === 0) return { status: "not_found" };

    const latest = thread.find((row) => !row.archivedAt && !row.deletedAt);
    const email = locked.find((row) => row.id === latestEmailId);
    if (!email || latest?.id !== latestEmailId) {
      return {
        status: "changed",
        subject: (latest ?? thread[0]).subject,
        wasInInbox: latest !== undefined,
      };
    }

    const [oldTag] = await tx
      .select({ name: tags.name })
      .from(emailTags)
      .innerJoin(tags, eq(emailTags.tagId, tags.id))
      .where(and(eq(emailTags.emailId, email.id), gte(emailTags.confidence, CONFIDENCE_THRESHOLD)))
      .orderBy(desc(emailTags.confidence), asc(tags.sortOrder), asc(tags.name))
      .limit(1);

    await retagEmails(tx, userId, locked, newTagId, USER_CORRECTION);
    return {
      status: "corrected",
      email,
      oldTag: oldTag?.name ?? null,
      updatedIds: locked.map((row) => row.id),
    };
  });
}

/**
 * Gives the user's chosen emails the tag an email like them was corrected to.
 * Ids that aren't the user's, and the corrected email itself, are ignored.
 * Returns how many emails were updated.
 */
export async function correctSimilarEmails(
  userId: string,
  correctedEmailId: string,
  similarIds: string[],
  newTagId: string
): Promise<number> {
  return db.transaction(async (tx) => {
    const locked = await lockEmails(
      tx,
      userId,
      and(inArray(emails.id, similarIds), ne(emails.id, correctedEmailId))
    );
    await retagEmails(tx, userId, locked, newTagId, SIMILAR_CORRECTION);
    return locked.length;
  });
}

/**
 * The user's unarchived, non-deleted emails that a correction of this email
 * applies to, newest first, each with the tag it shows. An email with several
 * visible tags has a row for each.
 */
export async function findSimilarInboxEmails(userId: string, email: Email, excludeIds: string[]) {
  const candidates = await db
    .select({
      id: emails.id,
      subject: emails.subject,
      from: emails.from,
      snippet: emails.snippet,
      date: emails.date,
      listId: emails.listId,
      isNoreply: emails.isNoreply,
      hasUnsubscribe: emails.hasUnsubscribe,
      currentTagId: emailTags.tagId,
      currentTagName: tags.name,
      currentTagDisplayName: tags.displayName,
      currentTagIcon: tags.icon,
    })
    .from(emails)
    // Only join visible tags; hidden low-confidence guesses show as no tag
    .leftJoin(
      emailTags,
      and(eq(emails.id, emailTags.emailId), gte(emailTags.confidence, CONFIDENCE_THRESHOLD))
    )
    .leftJoin(tags, eq(emailTags.tagId, tags.id))
    .where(
      and(
        eq(emails.userId, userId),
        isNull(emails.archivedAt),
        isNull(emails.deletedAt),
        // No pair of emails reaches the HIGH threshold without sharing a sender
        sql`strpos(lower(${emails.from}), ${extractEmailAddress(email.from).toLowerCase()}) > 0`
      )
    )
    .orderBy(desc(emails.date), desc(emails.id));

  const excluded = new Set(excludeIds);
  return candidates.filter(
    (candidate) =>
      !excluded.has(candidate.id) && areSimilar(candidate, email, SIMILARITY_THRESHOLD.HIGH)
  );
}

/** How many inbox emails like this one don't have the given tag. */
export async function countSimilarWithDifferentTag(
  userId: string,
  email: Email,
  tagId: string,
  excludeIds: string[]
): Promise<number> {
  const similar = await findSimilarInboxEmails(userId, email, excludeIds);
  const ids = new Set(similar.map((row) => row.id));
  for (const row of similar) {
    if (row.currentTagId === tagId) ids.delete(row.id);
  }
  return ids.size;
}

function inInbox(threadId: string) {
  return and(eq(emails.threadId, threadId), isNull(emails.archivedAt), isNull(emails.deletedAt));
}

/** Locking the rows makes overlapping corrections of the same emails run one after the other. */
function lockEmails(tx: Transaction, userId: string, which: SQL | undefined) {
  return tx
    .select()
    .from(emails)
    .where(and(eq(emails.userId, userId), which))
    .orderBy(emails.id)
    .for("update");
}

/** Replaces the locked emails' tags and records a correction for each. */
async function retagEmails(
  tx: Transaction,
  userId: string,
  locked: Email[],
  newTagId: string,
  { source, confidence, appliedToSimilar }: typeof USER_CORRECTION
) {
  if (locked.length === 0) return;
  const ids = locked.map((email) => email.id);

  const oldTags = await tx.delete(emailTags).where(inArray(emailTags.emailId, ids)).returning();

  await tx
    .insert(emailTags)
    .values(ids.map((emailId) => ({ emailId, tagId: newTagId, source, confidence })));

  // An email has one correction per tag, so correcting it back to a tag refreshes that row
  await tx
    .insert(classificationCorrections)
    .values(
      locked.map((email) => {
        const oldTag = oldTags.find((tag) => tag.emailId === email.id);
        return {
          userId,
          emailId: email.id,
          oldTagId: oldTag?.tagId ?? null,
          newTagId,
          oldSource: oldTag?.source ?? null,
          oldConfidence: oldTag?.confidence ?? null,
          // now() is when the transaction started, which can be before a correction it waited for
          correctedAt: sql`clock_timestamp()`,
          appliedToSimilar,
          correctionContext: getCorrectionContext(email),
        };
      })
    )
    .onConflictDoUpdate({
      target: [classificationCorrections.emailId, classificationCorrections.newTagId],
      set: {
        oldTagId: sql`excluded.old_tag_id`,
        oldSource: sql`excluded.old_source`,
        oldConfidence: sql`excluded.old_confidence`,
        correctedAt: sql`excluded.corrected_at`,
        appliedToSimilar: sql`excluded.applied_to_similar`,
        correctionContext: sql`excluded.correction_context`,
      },
    });
}

/** Email metadata snapshot stored with a correction. */
function getCorrectionContext(email: Email) {
  return {
    from: email.from,
    subject: email.subject,
    snippet: email.snippet,
    listId: email.listId,
    isNoreply: email.isNoreply,
    recipientCount: email.recipientCount,
    hasUnsubscribe: email.hasUnsubscribe,
  };
}
