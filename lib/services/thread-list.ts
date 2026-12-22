import { db } from "@/db";
import {
  countMatchingThreads,
  hasTagCondition,
  matchingEmailsCondition,
  UNCLASSIFIED_TAG,
  type ThreadFilter,
} from "@/lib/services/thread-filter";
import { sql } from "drizzle-orm";

export type ThreadListItem = {
  threadId: string;
  subject: string | null;
  from: string;
  snippet: string | null;
  hasUnsubscribe: boolean | null;
  unsubscribeUrl: string | null;
  latestEmailId: string;
  smartTag: string | null;
  smartTagIcon: string | null;
  smartTagColor: string | null;
  smartTagSource: string | null;
  smartTagConfidence: number | null;
  /** Newest message matching the filter, not necessarily the thread's newest. */
  date: string;
  /** Messages matching the filter, not every unarchived message in the thread. */
  messageCount: number;
};

/**
 * One page of the user's inbox threads that match the filter, newest first.
 * Subject, sender, snippet and smart tag come from the thread's latest
 * unarchived message.
 */
export async function listThreads(
  userId: string,
  filter: ThreadFilter,
  { limit, offset }: { limit: number; offset: number }
): Promise<ThreadListItem[]> {
  // Paginate over the cheap per-thread aggregate first, then look up the
  // latest email (and its smart tag) once per thread on this page only.
  return db.execute<ThreadListItem>(sql`
    WITH page AS (
      SELECT
        e.thread_id,
        MAX(e.date) AS date,
        COUNT(*)::int AS message_count
      FROM emails e
      WHERE ${matchingEmailsCondition(userId, filter)}
      GROUP BY e.thread_id
      ORDER BY MAX(e.date) DESC, e.thread_id
      LIMIT ${limit}
      OFFSET ${offset}
    )
    SELECT
      page.thread_id AS "threadId",
      latest.subject,
      latest."from",
      latest.snippet,
      latest.has_unsubscribe AS "hasUnsubscribe",
      latest.unsubscribe_url AS "unsubscribeUrl",
      latest.id AS "latestEmailId",
      smart_tag.name AS "smartTag",
      smart_tag.icon AS "smartTagIcon",
      smart_tag.color AS "smartTagColor",
      smart_tag.source AS "smartTagSource",
      smart_tag.confidence AS "smartTagConfidence",
      -- Raw execute skips Drizzle's timestamp mapping; emit the same ISO string
      to_char(page.date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS date,
      page.message_count AS "messageCount"
    FROM page
    CROSS JOIN LATERAL (
      SELECT e2.id, e2.subject, e2."from", e2.snippet, e2.has_unsubscribe, e2.unsubscribe_url
      FROM emails e2
      WHERE e2.thread_id = page.thread_id
        AND e2.user_id = ${userId}
        AND e2.archived_at IS NULL
        AND e2.deleted_at IS NULL
      ORDER BY e2.date DESC, e2.id DESC
      LIMIT 1
    ) latest
    LEFT JOIN LATERAL (
      SELECT t.name, t.icon, t.color, et.source, et.confidence
      FROM email_tags et
      JOIN tags t ON t.id = et.tag_id
      WHERE et.email_id = latest.id
        AND et.confidence >= 0.7
      ORDER BY et.confidence DESC, t.sort_order, t.name
      LIMIT 1
    ) smart_tag ON true
    ORDER BY page.date DESC, page.thread_id
  `);
}

export type ThreadTagCoverage = {
  threadId: string;
  /** Messages that archiving the thread would archive. */
  unarchived: number;
  /** How many of those carry the tag. */
  tagged: number;
  /** How the newest message carrying the tag got it; null for "unclassified". */
  source: string | null;
  confidence: number | null;
};

/**
 * How much of each thread carries a tag, ignoring any search. A thread matches
 * a tag when any message carries it, but archiving takes the whole thread, so
 * the gap between the counts is what would be archived without having the tag.
 */
export async function getTagCoverage(
  userId: string,
  threadIds: string[],
  tag: string | null
): Promise<ThreadTagCoverage[]> {
  if (threadIds.length === 0) return [];
  const tagged = tag ? sql`COUNT(*) FILTER (WHERE ${hasTagCondition(tag)})::int` : sql`0`;
  return db.execute<ThreadTagCoverage>(sql`
    SELECT
      e.thread_id AS "threadId",
      COUNT(*)::int AS unarchived,
      ${tagged} AS tagged,
      (ARRAY_AGG(applied.source ORDER BY e.date DESC) FILTER (WHERE applied.source IS NOT NULL))[1] AS source,
      (ARRAY_AGG(applied.confidence ORDER BY e.date DESC) FILTER (WHERE applied.source IS NOT NULL))[1] AS confidence
    FROM emails e
    LEFT JOIN LATERAL (
      SELECT et.source, et.confidence
      FROM email_tags et
      JOIN tags t ON t.id = et.tag_id
      WHERE et.email_id = e.id
        AND t.name = ${tag}
        AND et.confidence >= 0.7
    ) applied ON true
    WHERE ${matchingEmailsCondition(userId, {})}
      AND e.thread_id IN (${sql.join(threadIds.map((id) => sql`${id}`), sql`, `)})
    GROUP BY e.thread_id
  `);
}

export type TagThreadCount = { name: string; displayName: string; threadCount: number };

/**
 * Every tag the inbox can be filtered by, with the number of threads that
 * filter lists. Ends with the "unclassified" pseudo-tag.
 */
export async function listTagThreadCounts(userId: string): Promise<TagThreadCount[]> {
  const [tagRows, unclassified] = await Promise.all([
    db.execute<TagThreadCount>(sql`
      SELECT
        t.name,
        t.display_name AS "displayName",
        COALESCE(counts.threads, 0) AS "threadCount"
      FROM tags t
      LEFT JOIN (
        SELECT et.tag_id, COUNT(DISTINCT e.thread_id)::int AS threads
        FROM emails e
        JOIN email_tags et ON et.email_id = e.id AND et.confidence >= 0.7
        WHERE ${matchingEmailsCondition(userId, {})}
        GROUP BY et.tag_id
      ) counts ON counts.tag_id = t.id
      ORDER BY t.sort_order, t.name
    `),
    countMatchingThreads(userId, { tag: UNCLASSIFIED_TAG }),
  ]);
  return [
    ...tagRows,
    { name: UNCLASSIFIED_TAG, displayName: "Unclassified", threadCount: unclassified },
  ];
}

/** Every name `ThreadFilter.tag` can match. */
export async function listTagNames(): Promise<string[]> {
  const rows = await db.execute<{ name: string }>(sql`
    SELECT t.name FROM tags t ORDER BY t.sort_order, t.name
  `);
  return [...rows.map((row) => row.name), UNCLASSIFIED_TAG];
}
