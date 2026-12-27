import { withAuth } from "@/lib/api/with-auth";
import { db } from "@/db";
import { emails, userStats } from "@/db/schema";
import { markSynced, syncInboxPage, syncStart } from "@/lib/services/sync";
import { classifyEmailsBatch, classifyUntaggedBacklog } from "@/lib/services/classify-batch";
import { NextResponse } from "next/server";
import { getValidAccessToken } from "@/lib/services/token";
import { reauthErrorResponse } from "@/lib/api/token-error";
import { waitUntil } from "@vercel/functions";
import { eq, and, isNull, count } from "drizzle-orm";

export const maxDuration = 60;

export const POST = withAuth(async (request, user) => {
  try {
    const accessToken = await getValidAccessToken(user.id);

    const statsResult = await db
      .select()
      .from(userStats)
      .where(eq(userStats.userId, user.id));

    const lastSyncedAt = statsResult[0]?.lastSyncedAt;

    const body = await request.json().catch(() => ({}));
    const { pageToken, after: requestedAfter } = body;
    const pinnedAfter = pageToken && requestedAfter ? new Date(requestedAfter) : null;
    const after =
      pinnedAfter && !isNaN(pinnedAfter.getTime()) ? pinnedAfter : syncStart(lastSyncedAt);

    const startedAt = new Date();
    const { insertedIds, nextPageToken } = await syncInboxPage(user.id, accessToken, {
      after,
      pageToken,
    });

    const isComplete = !nextPageToken;

    // Classify after responding so a slow LLM batch can't time out the sync
    // and keep lastSyncedAt from advancing. New emails go first; once the sync
    // reaches its last page, also chip away at never-classified older emails.
    if (insertedIds.length > 0 || isComplete) {
      waitUntil(
        (async () => {
          await classifyEmailsBatch(user.id, insertedIds);
          if (isComplete) await classifyUntaggedBacklog(user.id);
        })().catch((err) => {
          console.error("Background sync classification failed:", err);
        })
      );
    }

    // Get current count of unarchived emails in DB
    const dbCountResult = await db
      .select({ count: count() })
      .from(emails)
      .where(
        and(
          eq(emails.userId, user.id),
          isNull(emails.archivedAt),
          isNull(emails.deletedAt)
        )
      );

    const currentDbCount = dbCountResult[0]?.count || 0;

    const totalCount = statsResult[0]?.totalUnarchivedCount || 0;

    if (isComplete) await markSynced(user.id, startedAt);

    return NextResponse.json({
      synced: insertedIds.length,
      nextPageToken,
      after: after?.toISOString(),
      currentCount: currentDbCount,
      totalCount,
      isComplete,
    });
  } catch (error) {
    console.error("Error in /api/emails/sync/background:", error);

    const reauth = reauthErrorResponse(error);
    if (reauth) return reauth;

    return NextResponse.json(
      { error: "Failed to sync emails" },
      { status: 500 }
    );
  }
});
