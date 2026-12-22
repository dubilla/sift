import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api/with-auth";
import { reauthErrorResponse } from "@/lib/api/token-error";
import { archiveThreads } from "@/lib/services/archive";

export const POST = withAuth(async (request, user) => {
  try {
    const { threadIds } = await request.json();

    if (!Array.isArray(threadIds) || threadIds.length === 0) {
      return NextResponse.json(
        { error: "Invalid thread IDs" },
        { status: 400 }
      );
    }

    const archivedCount = await archiveThreads(user.id, threadIds);

    if (archivedCount === 0) {
      return NextResponse.json(
        { error: "No emails found for the specified threads" },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, archivedCount });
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
