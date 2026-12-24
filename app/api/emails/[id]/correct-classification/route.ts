import { getCurrentSession } from "@/lib/mobile-auth";
import { db } from "@/db";
import { emails, emailTags, tags, classificationCorrections } from "@/db/schema";
import { NextResponse } from "next/server";
import { eq, and, or, ne, isNull, gte, inArray, sql } from "drizzle-orm";
import { CONFIDENCE_THRESHOLD } from "@/lib/services/classifier";
import { areSimilar, extractEmailAddress, SIMILARITY_THRESHOLD } from "@/lib/services/similarity";

type Email = typeof emails.$inferSelect;

/**
 * Re-tags the email and every other unarchived, non-deleted email in its thread.
 * Returns the ids of the emails updated.
 */
async function correctThread(userId: string, email: Email, newTagId: string): Promise<string[]> {
  return db.transaction(async (tx) => {
    // Locking the rows makes overlapping moves of the same thread run one after the other
    const threadEmails = await tx
      .select()
      .from(emails)
      .where(
        and(
          eq(emails.userId, userId),
          or(
            eq(emails.id, email.id),
            email.threadId
              ? and(
                  eq(emails.threadId, email.threadId),
                  isNull(emails.archivedAt),
                  isNull(emails.deletedAt)
                )
              : undefined
          )
        )
      )
      .orderBy(emails.id)
      .for("update");
    const ids = threadEmails.map((e) => e.id);

    const oldTags = await tx.delete(emailTags).where(inArray(emailTags.emailId, ids)).returning();

    await tx
      .insert(emailTags)
      .values(ids.map((emailId) => ({ emailId, tagId: newTagId, source: "user", confidence: 1.0 })));

    // An email has one correction per tag, so moving a thread back to a tag refreshes that row
    await tx
      .insert(classificationCorrections)
      .values(
        threadEmails.map((threadEmail) => {
          const oldTag = oldTags.find((t) => t.emailId === threadEmail.id);
          return {
            userId,
            emailId: threadEmail.id,
            oldTagId: oldTag?.tagId ?? null,
            newTagId,
            oldSource: oldTag?.source ?? null,
            oldConfidence: oldTag?.confidence ?? null,
            appliedToSimilar: false,
            correctionContext: getCorrectionContext(threadEmail),
          };
        })
      )
      .onConflictDoUpdate({
        target: [classificationCorrections.emailId, classificationCorrections.newTagId],
        set: {
          oldTagId: sql`excluded.old_tag_id`,
          oldSource: sql`excluded.old_source`,
          oldConfidence: sql`excluded.old_confidence`,
          correctedAt: sql`excluded.corrected_at`,
          appliedToSimilar: sql`excluded.applied_to_similar`,
          correctionContext: sql`excluded.correction_context`,
        },
      });

    return ids;
  });
}

/** Re-tags only this email. */
async function correctEmail(userId: string, email: Email, newTagId: string) {
  // Get current classification (if any)
  const currentClassifications = await db
    .select({
      tagId: emailTags.tagId,
      source: emailTags.source,
      confidence: emailTags.confidence,
    })
    .from(emailTags)
    .where(eq(emailTags.emailId, email.id));

  const currentClassification = currentClassifications[0] || null;

  // Delete old classification(s) if they exist
  if (currentClassifications.length > 0) {
    await db.delete(emailTags).where(eq(emailTags.emailId, email.id));
  }

  // Insert new classification with source='user' and confidence=1.0
  await db.insert(emailTags).values({
    id: crypto.randomUUID(),
    emailId: email.id,
    tagId: newTagId,
    source: "user",
    confidence: 1.0,
  });

  // Insert correction record
  await db.insert(classificationCorrections).values({
    id: crypto.randomUUID(),
    userId,
    emailId: email.id,
    oldTagId: currentClassification?.tagId || null,
    newTagId: newTagId,
    oldSource: currentClassification?.source || null,
    oldConfidence: currentClassification?.confidence || null,
    appliedToSimilar: false,
    correctionContext: getCorrectionContext(email),
  });
}

/** Email metadata snapshot stored with a correction. */
function getCorrectionContext(email: Email) {
  return {
    from: email.from,
    subject: email.subject,
    snippet: email.snippet,
    listId: email.listId,
    isNoreply: email.isNoreply,
    recipientCount: email.recipientCount,
    hasUnsubscribe: email.hasUnsubscribe,
  };
}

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
    const { newTagId, reason, applyToSimilarIds, applyToThread } = body;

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
      // Verify all IDs belong to the user
      const similarEmails = await db
        .select()
        .from(emails)
        .where(
          and(
            eq(emails.userId, session.user.id),
            ne(emails.id, emailId) // Exclude the original email
          )
        );

      const validIds = new Set(similarEmails.map(e => e.id));
      const idsToUpdate = applyToSimilarIds.filter(id => validIds.has(id));

      // Apply correction to each similar email
      for (const similarEmailId of idsToUpdate) {
        const similarEmail = similarEmails.find(e => e.id === similarEmailId);
        if (!similarEmail) continue;

        // Get current classification
        const currentTags = await db
          .select()
          .from(emailTags)
          .where(eq(emailTags.emailId, similarEmailId));

        const oldTag = currentTags[0] || null;

        // Delete old classification
        if (currentTags.length > 0) {
          await db.delete(emailTags).where(eq(emailTags.emailId, similarEmailId));
        }

        // Insert new classification
        await db.insert(emailTags).values({
          id: crypto.randomUUID(),
          emailId: similarEmailId,
          tagId: newTagId,
          source: "pattern", // Mark as pattern-learned
          confidence: 0.9, // High confidence from user correction
        });

        // Store correction record
        await db.insert(classificationCorrections).values({
          id: crypto.randomUUID(),
          userId: session.user.id,
          emailId: similarEmailId,
          oldTagId: oldTag?.tagId || null,
          newTagId: newTagId,
          oldSource: oldTag?.source || null,
          oldConfidence: oldTag?.confidence || null,
          appliedToSimilar: true, // Mark as auto-applied
          correctionContext: getCorrectionContext(similarEmail),
        });
      }

      return NextResponse.json({
        success: true,
        message: `Classification corrected successfully and applied to ${idsToUpdate.length} similar emails`,
        appliedCount: idsToUpdate.length,
      });
    }

    // Correct the original email's classification, and its thread's when asked to
    let threadEmailIds: string[] | null = null;
    if (applyToThread === true) {
      threadEmailIds = await correctThread(session.user.id, email, newTagId);
    } else {
      await correctEmail(session.user.id, email, newTagId);
    }

    // Find similar emails to suggest for bulk correction
    const senderEmail = extractEmailAddress(email.from);

    // Get other unarchived emails from the same sender
    const candidateEmails = await db
      .select({
        id: emails.id,
        subject: emails.subject,
        from: emails.from,
        snippet: emails.snippet,
        date: emails.date,
        listId: emails.listId,
        isNoreply: emails.isNoreply,
        hasUnsubscribe: emails.hasUnsubscribe,
        currentTagId: emailTags.tagId,
        currentTagName: tags.name,
        currentTagDisplayName: tags.displayName,
        currentTagIcon: tags.icon,
      })
      .from(emails)
      // Only join visible tags; hidden low-confidence guesses show as no tag
      .leftJoin(
        emailTags,
        and(eq(emails.id, emailTags.emailId), gte(emailTags.confidence, CONFIDENCE_THRESHOLD))
      )
      .leftJoin(tags, eq(emailTags.tagId, tags.id))
      .where(
        and(
          eq(emails.userId, session.user.id),
          ne(emails.id, emailId), // Exclude the email we just corrected
          isNull(emails.archivedAt),
          isNull(emails.deletedAt)
        )
      )
      .limit(200); // Limit candidates for performance

    // Filter by similarity
    const similarEmails = candidateEmails.filter(candidate => {
      // Already moved with the thread
      if (threadEmailIds?.includes(candidate.id)) return false;

      const candidateMetadata = {
        from: candidate.from,
        subject: candidate.subject,
        listId: candidate.listId,
        isNoreply: candidate.isNoreply,
        hasUnsubscribe: candidate.hasUnsubscribe,
      };

      const correctedMetadata = {
        from: email.from,
        subject: email.subject,
        listId: email.listId,
        isNoreply: email.isNoreply,
        hasUnsubscribe: email.hasUnsubscribe,
      };

      return areSimilar(candidateMetadata, correctedMetadata, SIMILARITY_THRESHOLD.HIGH);
    }).map(e => ({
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
