import { db } from "@/db";
import { emails, emailTags, tags } from "@/db/schema";
import { withAuth } from "@/lib/api/with-auth";
import type { ClassifyDryRun } from "@/lib/diagnostics";
import { CONFIDENCE_THRESHOLD } from "@/lib/services/classifier";
import { classifyRow } from "@/lib/services/classify-batch";
import { and, eq, or } from "drizzle-orm";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

/**
 * Dry run: what the classifier would say about one of the caller's emails now,
 * next to the tags it has — what `sift classify <id> --dry-run` reads. `id` may
 * be the internal id or the Gmail externalId. Writes nothing: no tag, no
 * correction, no classification attempt.
 */
export const POST = withAuth(
  async (_request, user, { params }: { params: { id: string } }) => {
    try {
      const [email] = await db
        .select()
        .from(emails)
        .where(
          and(eq(emails.userId, user.id), or(eq(emails.id, params.id), eq(emails.externalId, params.id)))
        )
        .limit(1);

      if (!email) {
        return NextResponse.json({ error: "Email not found" }, { status: 404 });
      }

      const openaiApiKey = process.env.OPENAI_API_KEY;
      if (!openaiApiKey) {
        return NextResponse.json({ error: "OpenAI API key not configured" }, { status: 500 });
      }

      const [currentTags, result] = await Promise.all([
        db
          .select({
            name: tags.name,
            source: emailTags.source,
            confidence: emailTags.confidence,
            classifiedAt: emailTags.classifiedAt,
          })
          .from(emailTags)
          .innerJoin(tags, eq(emailTags.tagId, tags.id))
          .where(eq(emailTags.emailId, email.id)),
        classifyRow(email, openaiApiKey, user.id),
      ]);

      const dryRun: ClassifyDryRun = {
        email: { id: email.id, externalId: email.externalId },
        proposed: {
          tag: result.tag,
          source: result.source,
          confidence: result.confidence,
          reason: result.reason,
        },
        outcome: !result.tag
          ? "error"
          : result.confidence >= CONFIDENCE_THRESHOLD
            ? "tagged"
            : "no_match",
        threshold: CONFIDENCE_THRESHOLD,
        currentTags: currentTags.map((row) => ({
          ...row,
          classifiedAt: row.classifiedAt.toISOString(),
        })),
      };

      return NextResponse.json(dryRun);
    } catch (error) {
      console.error("Error in /api/diagnostics/emails/[id]/classify:", error);
      return NextResponse.json({ error: "Failed to classify email" }, { status: 500 });
    }
  }
);
