import { db } from "@/db";
import { emails, activityLog } from "@/db/schema";
import { archiveThreads } from "@/lib/services/archive";
import { archiveEmail } from "@/lib/services/gmail";
import { getCurrentSession } from "@/lib/mobile-auth";
import { eq, and, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getValidAccessToken } from "@/lib/services/token";
import { reauthErrorResponse } from "@/lib/api/token-error";

/**
 * With `{ openedInClient: true }`, the caller has already opened the unsubscribe
 * page or compose window, so this only archives the thread (or the one email, if
 * it has no thread) and logs it. Without it, the server requests http(s) links
 * itself and archives the one email, and hands mailto links back to the caller
 * without archiving.
 */
export async function POST(
  request: Request,
  { params }: { params: { id: string } }
) {
  try {
    const session = await getCurrentSession(request);

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailId = params.id;
    const body = await request.json().catch(() => null);
    const openedInClient = body?.openedInClient === true;

    const existingEmail = await db
      .select()
      .from(emails)
      .where(
        and(
          eq(emails.id, emailId),
          eq(emails.userId, session.user.id),
          isNull(emails.archivedAt)
        )
      )
      .limit(1);

    if (!existingEmail.length) {
      return NextResponse.json(
        { error: "Email not found or already archived" },
        { status: 404 }
      );
    }

    const email = existingEmail[0];

    if (!email.hasUnsubscribe || !email.unsubscribeUrl) {
      return NextResponse.json(
        { error: "Email does not have unsubscribe information" },
        { status: 400 }
      );
    }

    if (openedInClient && email.threadId) {
      const { failedThreadCount } = await archiveThreads(session.user.id, [email.threadId]);

      if (failedThreadCount > 0) {
        return NextResponse.json({ error: "Failed to archive thread" }, { status: 500 });
      }

      await db.insert(activityLog).values({
        id: crypto.randomUUID(),
        userId: session.user.id,
        action: "unsubscribe",
        emailId,
      });

      return NextResponse.json({ success: true });
    }

    if (!openedInClient) {
      // Handle different unsubscribe methods
      if (email.unsubscribeUrl.startsWith("mailto:")) {
        // For mailto links, return the URL to the client to open
        return NextResponse.json({
          success: false,
          requiresMailto: true,
          mailtoUrl: email.unsubscribeUrl,
        });
      } else if (
        email.unsubscribeUrl.startsWith("https://") ||
        email.unsubscribeUrl.startsWith("http://")
      ) {
        // Make HTTP request to unsubscribe
        try {
          const unsubscribeResponse = await fetch(email.unsubscribeUrl, {
            method: "GET",
            redirect: "follow",
          });

          if (!unsubscribeResponse.ok) {
            console.error(
              "Unsubscribe request failed:",
              unsubscribeResponse.status
            );
            return NextResponse.json(
              { error: "Failed to unsubscribe" },
              { status: 500 }
            );
          }
        } catch (error) {
          console.error("Error making unsubscribe request:", error);
          return NextResponse.json(
            { error: "Failed to unsubscribe" },
            { status: 500 }
          );
        }
      } else {
        return NextResponse.json(
          { error: "Unsupported unsubscribe URL format" },
          { status: 400 }
        );
      }
    }

    // Get valid access token (refreshes if expired)
    const accessToken = await getValidAccessToken(session.user.id);

    // Archive the email in Gmail
    await archiveEmail(accessToken, email.externalId);

    // Update database
    await db
      .update(emails)
      .set({ archivedAt: new Date() })
      .where(eq(emails.id, emailId));

    // Log activity
    await db.insert(activityLog).values({
      id: crypto.randomUUID(),
      userId: session.user.id,
      action: "unsubscribe",
      emailId: emailId,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error in /api/emails/[id]/unsubscribe:", error);
    const reauth = reauthErrorResponse(error);
    if (reauth) return reauth;
    return NextResponse.json(
      { error: "Failed to unsubscribe" },
      { status: 500 }
    );
  }
}
