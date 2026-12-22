import { db } from "@/db";
import {
  asanaTasks,
  classificationCorrections,
  crewTasks,
  emails,
  emailTags,
  todoistTasks,
  userStats,
} from "@/db/schema";
import { withAuth } from "@/lib/api/with-auth";
import { DEFAULT_SINCE, parseSince, type HealthReport } from "@/lib/diagnostics";
import { and, count, desc, eq, gte, isNull, lt, not, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

// Sync is expected to run at least this often; older means it has stalled.
const STALE_SYNC_MS = 6 * 60 * 60 * 1000;
// Sync classifies right after ingesting, so an email this old with no attempt
// means classification never ran for it.
const CLASSIFY_GRACE_MS = 15 * 60 * 1000;
const TOP_ERRORS_LIMIT = 5;

/**
 * Production health for the caller's own account — what the `sift health` CLI
 * reads. Everything is scoped to the authenticated user.
 */
export const GET = withAuth(async (request, user) => {
  const since = new URL(request.url).searchParams.get("since") || DEFAULT_SINCE;
  const windowMs = parseSince(since);
  if (windowMs === null) {
    return NextResponse.json(
      { error: "Invalid since; use e.g. 30m, 24h, 7d (max 30d)" },
      { status: 400 }
    );
  }

  const to = new Date();
  const from = new Date(to.getTime() - windowMs);
  const classifyDeadline = new Date(to.getTime() - CLASSIFY_GRACE_MS);
  const inWindow = and(eq(emails.userId, user.id), gte(emails.createdAt, from));

  // Table-qualified by hand: a bare "id" would resolve to email_tags.id here.
  const hasTag = sql`exists (select 1 from ${emailTags} where ${emailTags}.${sql.identifier(emailTags.emailId.name)} = ${emails}.${sql.identifier(emails.id.name)})`;

  try {
    const taskCount = (table: typeof asanaTasks | typeof todoistTasks | typeof crewTasks) =>
      db
        .select({ count: count() })
        .from(table)
        .where(and(eq(table.userId, user.id), gte(table.createdAt, from)));

    const [statsRows, emailRows, errorRows, correctionRows, asanaRows, todoistRows, crewRows] =
      await Promise.all([
        db
          .select({ lastSyncedAt: userStats.lastSyncedAt })
          .from(userStats)
          .where(eq(userStats.userId, user.id)),
        // createdAt is when Sift ingested the email (date is when it was sent).
        db
          .select({
            ingested: count(),
            tagged: sql<number>`count(*) filter (where ${hasTag})`.mapWith(
              Number
            ),
            attempted: sql<number>`count(*) filter (where ${emails.classificationAttemptedAt} is not null)`.mapWith(
              Number
            ),
            errored: sql<number>`count(*) filter (where ${emails.classificationOutcome} = 'error')`.mapWith(
              Number
            ),
            // A tag proves classification ran, even with no attempt on record.
            overdue: sql<number>`count(*) filter (where ${and(isNull(emails.classificationAttemptedAt), lt(emails.createdAt, classifyDeadline), not(hasTag))})`.mapWith(
              Number
            ),
          })
          .from(emails)
          .where(inWindow),
        db
          .select({ message: emails.classificationReason, count: count() })
          .from(emails)
          .where(and(inWindow, eq(emails.classificationOutcome, "error")))
          .groupBy(emails.classificationReason)
          .orderBy(desc(count()))
          .limit(TOP_ERRORS_LIMIT),
        db
          .select({ count: count() })
          .from(classificationCorrections)
          .where(
            and(
              eq(classificationCorrections.userId, user.id),
              gte(classificationCorrections.correctedAt, from)
            )
          ),
        taskCount(asanaTasks),
        taskCount(todoistTasks),
        taskCount(crewTasks),
      ]);

    const lastSyncedAt = statsRows[0]?.lastSyncedAt ?? null;
    const ingested = emailRows[0]?.ingested ?? 0;
    const tagged = emailRows[0]?.tagged ?? 0;
    const attempted = emailRows[0]?.attempted ?? 0;
    const errored = emailRows[0]?.errored ?? 0;
    const overdue = emailRows[0]?.overdue ?? 0;

    const warnings: string[] = [];
    if (!lastSyncedAt) {
      warnings.push("No sync has ever completed for this account.");
    } else if (to.getTime() - lastSyncedAt.getTime() > STALE_SYNC_MS) {
      warnings.push(`Last sync was more than ${STALE_SYNC_MS / 3600000}h ago.`);
    }
    if (ingested > 0 && tagged === 0) {
      warnings.push(
        `${ingested} emails ingested in the last ${since} but none were tagged — classification may not be writing tags.`
      );
    }
    if (overdue > 0) {
      warnings.push(
        `${overdue} emails ingested over ${CLASSIFY_GRACE_MS / 60000}m ago were never sent to the classifier — sync may be failing before classification.`
      );
    }
    if (errored > 0) {
      warnings.push(`${errored} emails failed their last classification attempt — see top errors.`);
    }

    const report: HealthReport = {
      window: { since, from: from.toISOString(), to: to.toISOString() },
      user_stats: { last_synced_at: lastSyncedAt?.toISOString() ?? null },
      emails: { ingested, tagged, untagged: ingested - tagged },
      classification: {
        attempted,
        never_attempted: ingested - attempted,
        errored,
        top_errors: errorRows.map((row) => ({ message: row.message ?? "(no message)", count: row.count })),
      },
      classification_corrections: correctionRows[0]?.count ?? 0,
      integration_tasks: {
        asana: asanaRows[0]?.count ?? 0,
        todoist: todoistRows[0]?.count ?? 0,
        crew: crewRows[0]?.count ?? 0,
      },
      warnings,
    };

    return NextResponse.json(report);
  } catch (error) {
    console.error("Error in /api/diagnostics/health:", error);
    return NextResponse.json({ error: "Failed to compute health" }, { status: 500 });
  }
});
