import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api/with-auth";
import { reauthErrorResponse } from "@/lib/api/token-error";
import { archiveThreads } from "@/lib/services/archive";
import { findMatchingThreadIds, isEmptyThreadFilter } from "@/lib/services/thread-filter";

const isOptionalString = (value: unknown): value is string | null | undefined =>
  value == null || typeof value === "string";

/**
 * Archives threads chosen either by `{ threadIds }` or by `{ q, tag }`, the
 * same filter `GET /api/threads` takes.
 *
 * A filter is resolved when the request arrives, not when the client counted
 * its matches: threads that started matching in between are archived too. The
 * returned counts are what was actually archived, so clients should report
 * those rather than an earlier `totalMatching`.
 *
 * An empty filter is rejected, since it would archive the entire inbox.
 */
export const POST = withAuth(async (request, user) => {
  try {
    const { threadIds, q, tag } = await request.json();
    const byFilter = threadIds === undefined && (q !== undefined || tag !== undefined);

    if (byFilter) {
      if (!isOptionalString(q) || !isOptionalString(tag) || isEmptyThreadFilter({ q, tag })) {
        return NextResponse.json({ error: "Invalid search filter" }, { status: 400 });
      }
    } else if (!Array.isArray(threadIds) || threadIds.length === 0) {
      return NextResponse.json(
        { error: "Invalid thread IDs" },
        { status: 400 }
      );
    }

    const ids: string[] = byFilter ? await findMatchingThreadIds(user.id, { q, tag }) : threadIds;
    const result = await archiveThreads(user.id, ids);

    // A filter that no longer matches anything has nothing left to do; unknown
    // thread IDs are a caller mistake.
    if (!byFilter && result.archivedCount === 0) {
      return NextResponse.json(
        { error: "No emails found for the specified threads" },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    console.error("Bulk archive error:", error);
    const reauth = reauthErrorResponse(error);
    if (reauth) return reauth;
    return NextResponse.json(
      { error: "Failed to bulk archive threads" },
      { status: 500 }
    );
  }
});
