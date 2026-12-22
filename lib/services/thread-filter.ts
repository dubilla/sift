import { db } from "@/db";
import { sql, type SQL } from "drizzle-orm";
import {
  escapeLikePattern,
  isEmptySearchQuery,
  parseSearchQuery,
} from "@/lib/utils/search-query";

export interface ThreadFilter {
  q?: string | null;
  tag?: string | null;
}

/** True when the filter narrows nothing, i.e. it matches the whole inbox. */
export function isEmptyThreadFilter({ q, tag }: ThreadFilter): boolean {
  return !tag && isEmptySearchQuery(parseSearchQuery(q ?? ""));
}

/** Pseudo-tag for emails without a visible tag. */
export const UNCLASSIFIED_TAG = "unclassified";

/** Whether an email, in a query over `emails e`, visibly carries the tag. */
export function hasTagCondition(tag: string): SQL {
  return tag === UNCLASSIFIED_TAG
    ? sql`NOT EXISTS (
            SELECT 1 FROM email_tags et
            WHERE et.email_id = e.id AND et.confidence >= 0.7
          )`
    : sql`EXISTS (
            SELECT 1
            FROM email_tags et
            JOIN tags t ON t.id = et.tag_id
            WHERE et.email_id = e.id
              AND t.name = ${tag}
              AND et.confidence >= 0.7
          )`;
}

/**
 * Conditions selecting the user's inbox emails that match the filter, for a
 * query over `emails e`. A thread matches when any of its emails does. The
 * inbox list, its total and filter-based archiving all use this, so they agree
 * on what a search matches.
 */
export function matchingEmailsCondition(userId: string, { q, tag }: ThreadFilter): SQL {
  const tagCondition = tag ? sql`AND ${hasTagCondition(tag)}` : sql``;

  const parsedQuery = parseSearchQuery(q ?? "");
  const contains = (term: string) => `%${escapeLikePattern(term)}%`;
  const searchClauses: SQL[] = [
    ...parsedQuery.text.map(
      (term) => sql`AND (e.subject ILIKE ${contains(term)} OR e."from" ILIKE ${contains(term)} OR e.snippet ILIKE ${contains(term)})`
    ),
    ...parsedQuery.from.map((term) => sql`AND e."from" ILIKE ${contains(term)}`),
    ...parsedQuery.subject.map((term) => sql`AND e.subject ILIKE ${contains(term)}`),
  ];
  const searchCondition = searchClauses.length > 0 ? sql.join(searchClauses, sql` `) : sql``;

  return sql`e.user_id = ${userId}
          AND e.thread_id IS NOT NULL
          AND e.archived_at IS NULL
          AND e.deleted_at IS NULL
          ${tagCondition}
          ${searchCondition}`;
}

export async function countMatchingThreads(userId: string, filter: ThreadFilter): Promise<number> {
  const [row] = await db.execute<{ total: number }>(sql`
    SELECT COUNT(DISTINCT e.thread_id)::int AS total
    FROM emails e
    WHERE ${matchingEmailsCondition(userId, filter)}
  `);
  return row?.total ?? 0;
}

export async function findMatchingThreadIds(userId: string, filter: ThreadFilter): Promise<string[]> {
  const rows = await db.execute<{ threadId: string }>(sql`
    SELECT DISTINCT e.thread_id AS "threadId"
    FROM emails e
    WHERE ${matchingEmailsCondition(userId, filter)}
  `);
  return rows.map((row) => row.threadId);
}
