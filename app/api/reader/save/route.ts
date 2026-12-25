import { getCurrentSession } from "@/lib/mobile-auth";
import { db } from "@/db";
import { activityLog, emails, readerSettings } from "@/db/schema";
import { saveToReader } from "@/lib/services/reader";
import { resolveArticleUrl } from "@/lib/services/resolve-link";
import { saveEmailToReader } from "@/lib/services/save-to-reader";
import { reauthErrorResponse } from "@/lib/api/token-error";
import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  return ["http:", "https:"].includes(new URL(value).protocol);
}

export async function POST(request: Request) {
  try {
    const session = await getCurrentSession(request);

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const emailId = typeof body.emailId === "string" ? body.emailId : "";

    if (!emailId) {
      return NextResponse.json(
        { error: "emailId is required" },
        { status: 400 }
      );
    }

    const linkUrl: unknown = body.url;

    if (linkUrl !== undefined && !isHttpUrl(linkUrl)) {
      return NextResponse.json(
        { error: "url must be a valid http(s) URL" },
        { status: 400 }
      );
    }

    const settings = await db
      .select()
      .from(readerSettings)
      .where(eq(readerSettings.userId, session.user.id))
      .limit(1);

    if (settings.length === 0) {
      return NextResponse.json(
        { error: "Readwise Reader not connected" },
        { status: 403 }
      );
    }

    const [email] = await db
      .select()
      .from(emails)
      .where(
        and(
          eq(emails.id, emailId),
          eq(emails.userId, session.user.id),
          isNull(emails.deletedAt)
        )
      )
      .limit(1);

    if (!email) {
      return NextResponse.json({ error: "Email not found" }, { status: 404 });
    }

    if (linkUrl !== undefined) {
      const articleUrl = await resolveArticleUrl(linkUrl);

      if (!articleUrl) {
        return NextResponse.json(
          {
            error:
              "Couldn't find the article behind this link. Open it and save it from there.",
          },
          { status: 422 }
        );
      }

      const doc = await saveToReader(settings[0].accessToken, {
        url: articleUrl,
        location: "new",
      });

      await db.insert(activityLog).values({
        id: crypto.randomUUID(),
        userId: session.user.id,
        action: "save_link_to_reader",
        emailId,
      });

      return NextResponse.json({
        success: true,
        document: { id: doc.id, url: doc.url },
      });
    }

    const doc = await saveEmailToReader(
      settings[0].accessToken,
      session.user.id,
      email
    );

    return NextResponse.json({
      success: true,
      document: { id: doc.id, url: doc.url },
    });
  } catch (error) {
    console.error("Error in /api/reader/save:", error);
    const reauth = reauthErrorResponse(error);
    if (reauth) return reauth;
    return NextResponse.json(
      { error: "Failed to save to Reader" },
      { status: 500 }
    );
  }
}
