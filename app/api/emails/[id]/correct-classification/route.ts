import { getCurrentSession } from "@/lib/mobile-auth";
import { db } from "@/db";
import { emails, tags } from "@/db/schema";
import { NextResponse } from "next/server";
import { eq, and } from "drizzle-orm";
import {
  correctEmail,
  correctSimilarEmails,
  correctThread,
  findSimilarInboxEmails,
} from "@/lib/services/correct-tag";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getCurrentSession(request);

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id: emailId } = await params;
    const body = await request.json();
    const { newTagId, applyToSimilarIds, applyToThread } = body;

    if (!newTagId) {
      return NextResponse.json(
        { error: "newTagId is required" },
        { status: 400 }
      );
    }

    // Fetch the email to verify ownership
    const [email] = await db
      .select()
      .from(emails)
      .where(and(eq(emails.id, emailId), eq(emails.userId, session.user.id)))
      .limit(1);

    if (!email) {
      return NextResponse.json(
        { error: "Email not found" },
        { status: 404 }
      );
    }

    // Fetch the new tag to verify it exists
    const [newTag] = await db
      .select()
      .from(tags)
      .where(eq(tags.id, newTagId))
      .limit(1);

    if (!newTag) {
      return NextResponse.json({ error: "Tag not found" }, { status: 404 });
    }

    // If applying to similar emails, the original was already corrected in the first call.
    // Skip re-correcting it and just handle the similar emails.
    if (applyToSimilarIds && Array.isArray(applyToSimilarIds) && applyToSimilarIds.length > 0) {
      const appliedCount = await correctSimilarEmails(
        session.user.id,
        email.id,
        applyToSimilarIds.filter((id: unknown) => typeof id === "string"),
        newTagId
      );

      return NextResponse.json({
        success: true,
        message: `Classification corrected successfully and applied to ${appliedCount} similar emails`,
        appliedCount,
      });
    }

    // Correct the original email's classification, and its thread's when asked to
    let threadEmailIds: string[] | null = null;
    if (applyToThread === true) {
      threadEmailIds = await correctThread(session.user.id, email, newTagId);
    } else {
      await correctEmail(session.user.id, email.id, newTagId);
    }

    // Suggest similar emails for bulk correction, leaving out those already moved
    const similarRows = await findSimilarInboxEmails(session.user.id, email, [
      email.id,
      ...(threadEmailIds ?? []),
    ]);
    const similarEmails = similarRows.map((e) => ({
      id: e.id,
      subject: e.subject,
      from: e.from,
      snippet: e.snippet,
      date: e.date?.toISOString(),
      currentTag: e.currentTagId ? {
        id: e.currentTagId,
        name: e.currentTagName!,
        displayName: e.currentTagDisplayName!,
        icon: e.currentTagIcon,
      } : null,
    }));

    return NextResponse.json({
      success: true,
      message: "Classification corrected successfully",
      similarEmails: similarEmails.slice(0, 50), // Limit to 50 for UX
      similarCount: similarEmails.length,
      ...(threadEmailIds && { threadEmailsUpdated: threadEmailIds.length }),
    });
  } catch (error) {
    console.error("Error correcting classification:", error);
    return NextResponse.json(
      { error: "Failed to correct classification" },
      { status: 500 }
    );
  }
}
