import { getCurrentSession } from "@/lib/mobile-auth";
import { countMatchingThreads } from "@/lib/services/thread-filter";
import { listThreads } from "@/lib/services/thread-list";
import { isEmptySearchQuery, parseSearchQuery } from "@/lib/utils/search-query";
import { NextResponse } from "next/server";

export async function GET(request: Request) {
  try {
    const session = await getCurrentSession(request);

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Get pagination params from query string
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get("page") || "1");
    const limit = parseInt(searchParams.get("limit") || "100");
    // An explicit offset lets clients that removed rows locally (e.g. archived them)
    // resume from what they still hold instead of skipping past shifted rows.
    const offsetParam = parseInt(searchParams.get("offset") ?? "");
    const offset = Number.isInteger(offsetParam) && offsetParam >= 0 ? offsetParam : (page - 1) * limit;
    const filter = { q: searchParams.get("q"), tag: searchParams.get("tag") };
    const userId = session.user.id;

    // totalMatching is null without a search: only a search offers to select
    // every match, and the count scans all of the user's inbox emails.
    const isSearch = !isEmptySearchQuery(parseSearchQuery(filter.q ?? ""));
    const [threads, totalMatching] = await Promise.all([
      listThreads(userId, filter, { limit, offset }),
      isSearch ? countMatchingThreads(userId, filter) : null,
    ]);

    return NextResponse.json({
      threads,
      page,
      limit,
      hasMore: threads.length === limit,
      totalMatching,
    });
  } catch (error) {
    console.error("Error in /api/threads:", error);
    return NextResponse.json(
      { error: "Failed to fetch threads" },
      { status: 500 }
    );
  }
}
