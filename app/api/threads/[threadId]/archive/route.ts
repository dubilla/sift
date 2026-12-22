import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api/with-auth";
import { reauthErrorResponse } from "@/lib/api/token-error";
import { archiveThreads } from "@/lib/services/archive";

export const POST = withAuth(async (
  _request,
  user,
  { params }: { params: { threadId: string } }
) => {
  try {
    const { archivedCount, failedThreadCount } = await archiveThreads(user.id, [params.threadId]);

    if (archivedCount === 0) {
      return NextResponse.json(
        { error: "Thread not found or already archived" },
        { status: 404 }
      );
    }

    if (failedThreadCount > 0) {
      return NextResponse.json({ error: "Failed to archive thread" }, { status: 500 });
    }

    return NextResponse.json({ success: true, archivedCount });
  } catch (error) {
    console.error("Error in /api/threads/[threadId]/archive:", error);
    const reauth = reauthErrorResponse(error);
    if (reauth) return reauth;
    return NextResponse.json(
      { error: "Failed to archive thread" },
      { status: 500 }
    );
  }
});
