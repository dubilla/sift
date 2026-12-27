import { db } from "@/db";
import { emails, emailTags, tags } from "@/db/schema";
import { classifyEmail, CONFIDENCE_THRESHOLD } from "@/lib/services/classifier";
import type { ClassificationOutcome, ClassificationResult } from "@/lib/services/classifier-types";
import { DrizzleQueryError, and, desc, eq, inArray, isNull, lt, notExists, or } from "drizzle-orm";

const CONCURRENCY = 5;
const BACKLOG_BATCH_SIZE = 25;
/**
 * How long the sync that stored an email has to classify it before the backlog
 * picks it up. Longer than the maxDuration of the routes that sync.
 */
export const CLASSIFY_GRACE_MS = 90 * 1000;
export const MAX_ATTEMPT_REASON_LENGTH = 500;

/**
 * Drizzle's query errors carry the SQL and its params as the message, which can
 * quote email content and differs per row; the database's message is the cause.
 */
function errorMessage(err: unknown): string {
  if (err instanceof DrizzleQueryError) {
    return err.cause ? errorMessage(err.cause) : "Database query failed";
  }
  return err instanceof Error ? err.message : String(err);
}

/** Overwrite the latest classification attempt on the given emails. */
export async function recordClassificationAttempt(
  emailIds: string[],
  outcome: ClassificationOutcome,
  reason: string | null
): Promise<void> {
  if (emailIds.length === 0) return;
  await db
    .update(emails)
    .set({
      classificationAttemptedAt: new Date(),
      classificationOutcome: outcome,
      classificationReason: reason ? reason.slice(0, MAX_ATTEMPT_REASON_LENGTH) : null,
    })
    .where(inArray(emails.id, emailIds));
}

/** Record an attempt without letting a failed write mask the original problem. */
async function recordAttemptSafely(
  emailIds: string[],
  outcome: ClassificationOutcome,
  reason: string | null
): Promise<void> {
  try {
    await recordClassificationAttempt(emailIds, outcome, reason);
  } catch (err) {
    console.error(`Failed to record ${outcome} classification attempt for ${emailIds.join(",")}`, err);
  }
}

type EmailRow = typeof emails.$inferSelect;
export type TagsByName = Map<string, { id: string }>;
export type StoredClassification = {
  outcome: ClassificationOutcome;
  result: ClassificationResult | null;
};

/**
 * Run the classifier on a stored email without writing anything. Sync and the
 * dry-run diagnostics endpoint both go through here, so they can't disagree
 * about what the classifier sees.
 */
export function classifyRow(
  email: EmailRow,
  openaiApiKey: string,
  userId: string
): Promise<ClassificationResult> {
  return classifyEmail(
    {
      id: email.id,
      subject: email.subject,
      from: email.from,
      to: email.to,
      snippet: email.snippet,
      hasUnsubscribe: email.hasUnsubscribe || false,
      listId: email.listId,
      isNoreply: email.isNoreply || false,
      recipientCount: email.recipientCount || 1,
    },
    openaiApiKey,
    userId
  );
}

/**
 * Classify one email, store its tag, and record the attempt. Every result that
 * names a known tag is stored, even below the threshold: readers hide
 * low-confidence tags, and the stored row marks the email as attempted so
 * backlog catch-up doesn't pay to re-classify it. Failures store no tag, so the
 * email gets retried, but the attempt and its error are recorded. Never throws.
 */
export async function classifyAndStore(
  email: EmailRow,
  openaiApiKey: string,
  userId: string,
  tagsByName: TagsByName
): Promise<StoredClassification> {
  let result: ClassificationResult | null = null;
  try {
    result = await classifyRow(email, openaiApiKey, userId);

    if (!result.tag) {
      await recordAttemptSafely([email.id], "error", result.reason);
      return { outcome: "error", result };
    }

    const tag = tagsByName.get(result.tag);
    if (!tag) {
      await recordAttemptSafely([email.id], "error", `Unknown tag: ${result.tag}`);
      return { outcome: "error", result };
    }

    await db
      .insert(emailTags)
      .values({
        id: crypto.randomUUID(),
        emailId: email.id,
        tagId: tag.id,
        source: result.source,
        confidence: result.confidence,
      })
      .onConflictDoNothing();

    const outcome: ClassificationOutcome =
      result.confidence >= CONFIDENCE_THRESHOLD ? "tagged" : "no_match";
    await recordAttemptSafely(
      [email.id],
      outcome,
      `${result.tag} via ${result.source} (${result.confidence.toFixed(2)}): ${result.reason}`
    );
    return { outcome, result };
  } catch (err) {
    console.error(`Classification failed for email ${email.id}`, err);
    await recordAttemptSafely([email.id], "error", errorMessage(err));
    return { outcome: "error", result };
  }
}

/**
 * classified: stored at or above the confidence threshold (visible).
 * failed: nothing stored (skipped, LLM error, unknown tag, or exception), so
 * the email stays untagged and will be retried. The remainder were stored as
 * hidden low-confidence guesses.
 */
export type BatchResult = { classified: number; failed: number; total: number };

export async function classifyEmailsBatch(
  userId: string,
  emailIds: string[]
): Promise<BatchResult> {
  if (emailIds.length === 0) return { classified: 0, failed: 0, total: 0 };

  const openaiApiKey = process.env.OPENAI_API_KEY;
  if (!openaiApiKey) {
    console.warn("classifyEmailsBatch: OPENAI_API_KEY not set, skipping");
    await recordAttemptSafely(emailIds, "skipped", "OPENAI_API_KEY not set");
    return { classified: 0, failed: emailIds.length, total: emailIds.length };
  }

  let toClassify: EmailRow[];
  let tagsByName: TagsByName;
  try {
    toClassify = await db
      .select()
      .from(emails)
      .where(and(eq(emails.userId, userId), inArray(emails.id, emailIds)));
    if (toClassify.length === 0) return { classified: 0, failed: 0, total: 0 };

    const allTags = await db.select().from(tags);
    tagsByName = new Map(allTags.map((t) => [t.name, t]));
  } catch (err) {
    await recordAttemptSafely(emailIds, "error", errorMessage(err));
    throw err;
  }

  let classifiedCount = 0;
  let failedCount = 0;

  const classifyOne = async (email: EmailRow) => {
    const { outcome } = await classifyAndStore(email, openaiApiKey, userId, tagsByName);
    if (outcome === "tagged") classifiedCount++;
    if (outcome === "error") failedCount++;
  };

  for (let i = 0; i < toClassify.length; i += CONCURRENCY) {
    const chunk = toClassify.slice(i, i + CONCURRENCY);
    await Promise.all(chunk.map(classifyOne));
  }

  return { classified: classifiedCount, failed: failedCount, total: toClassify.length };
}

/** Keyset cursor over untagged emails, newest first. */
export type UntaggedCursor = { date: Date; id: string };

/**
 * The newest emails that have never been classified (no email_tags row),
 * strictly older than `before` when given. Every attempt that succeeds writes a
 * row, so re-running this naturally moves on; the cursor additionally lets a
 * single run step past emails that failed instead of re-fetching them forever.
 */
export async function findUntaggedEmails(
  userId: string,
  { limit, before, createdBefore }: { limit: number; before?: UntaggedCursor; createdBefore?: Date }
): Promise<UntaggedCursor[]> {
  return db
    .select({ id: emails.id, date: emails.date })
    .from(emails)
    .where(
      and(
        eq(emails.userId, userId),
        isNull(emails.archivedAt),
        isNull(emails.deletedAt),
        createdBefore ? lt(emails.createdAt, createdBefore) : undefined,
        notExists(
          db
            .select({ emailId: emailTags.emailId })
            .from(emailTags)
            .where(eq(emailTags.emailId, emails.id))
        ),
        before
          ? or(
              lt(emails.date, before.date),
              and(eq(emails.date, before.date), lt(emails.id, before.id))
            )
          : undefined
      )
    )
    .orderBy(desc(emails.date), desc(emails.id))
    .limit(limit);
}

/**
 * Classify the newest emails that have never been classified. Catches up on
 * emails synced before auto-classification worked, or whose classification
 * call failed. Leaves out emails stored moments ago, which their own sync is
 * still classifying.
 */
export async function classifyUntaggedBacklog(
  userId: string,
  limit = BACKLOG_BATCH_SIZE
): Promise<BatchResult> {
  const untagged = await findUntaggedEmails(userId, {
    limit,
    createdBefore: new Date(Date.now() - CLASSIFY_GRACE_MS),
  });
  return classifyEmailsBatch(
    userId,
    untagged.map((e) => e.id)
  );
}
