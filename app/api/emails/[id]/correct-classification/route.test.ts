// @vitest-environment node
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => {
  const { createPgliteDb } = await import("@/lib/test-utils/pglite-db");
  return { db: await createPgliteDb() };
});
vi.mock("@/lib/mobile-auth", () => ({ getCurrentSession: vi.fn() }));

import { db } from "@/db";
import { classificationCorrections, emails, emailTags, tags } from "@/db/schema";
import { getCurrentSession } from "@/lib/mobile-auth";
import { createEmail, createUser } from "@/lib/test-utils/task-managers";
import { POST } from "./route";

type Tag = typeof tags.$inferSelect;

let userId: string;
let tagA: Tag;
let tagB: Tag;

async function createTag() {
  const name = `tag_${crypto.randomUUID()}`;
  const [tag] = await db.insert(tags).values({ name, displayName: name }).returning();
  return tag;
}

async function createTaggedEmail(
  values: Partial<typeof emails.$inferInsert> = {},
  owner = userId
) {
  const email = await createEmail(owner, values);
  await db
    .insert(emailTags)
    .values({ emailId: email.id, tagId: tagA.id, source: "llm", confidence: 0.9 });
  return email;
}

async function correct(emailId: string, body: Record<string, unknown>) {
  const response = await POST(
    new Request(`http://localhost/api/emails/${emailId}/correct-classification`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: emailId }) }
  );
  return { status: response.status, body: await response.json() };
}

function tagsOf(emailId: string) {
  return db.select().from(emailTags).where(eq(emailTags.emailId, emailId));
}

async function correctionsOf(emailId: string) {
  const rows = await db
    .select()
    .from(classificationCorrections)
    .where(eq(classificationCorrections.emailId, emailId));
  return rows.sort((a, b) => b.correctedAt.getTime() - a.correctedAt.getTime());
}

beforeEach(async () => {
  userId = (await createUser()).id;
  tagA = await createTag();
  tagB = await createTag();
  vi.mocked(getCurrentSession).mockResolvedValue({ user: { id: userId } });
});

describe("POST /api/emails/[id]/correct-classification", () => {
  it("returns 401 when the user is not signed in", async () => {
    vi.mocked(getCurrentSession).mockResolvedValue(null);
    const email = await createTaggedEmail();

    expect(await correct(email.id, { newTagId: tagB.id })).toEqual({
      status: 401,
      body: { error: "Unauthorized" },
    });
  });

  it("returns 400 when newTagId is missing", async () => {
    const email = await createTaggedEmail();

    expect(await correct(email.id, {})).toEqual({
      status: 400,
      body: { error: "newTagId is required" },
    });
  });

  it("returns 404 for another user's email and leaves its tag alone", async () => {
    const other = await createUser();
    const email = await createTaggedEmail({}, other.id);

    expect(await correct(email.id, { newTagId: tagB.id })).toEqual({
      status: 404,
      body: { error: "Email not found" },
    });
    expect(await tagsOf(email.id)).toEqual([expect.objectContaining({ tagId: tagA.id })]);
    expect(await correctionsOf(email.id)).toEqual([]);
  });

  it("returns 404 when the tag is not found", async () => {
    const email = await createTaggedEmail();

    expect(await correct(email.id, { newTagId: crypto.randomUUID() })).toEqual({
      status: 404,
      body: { error: "Tag not found" },
    });
  });

  it("suggests similar emails that have no List-Id", async () => {
    const email = await createTaggedEmail({ subject: "Your payment is due" });
    const similar = await createTaggedEmail({ subject: "Payment due tomorrow" });
    await createTaggedEmail({ subject: "Earn cash back this summer" });

    const { status, body } = await correct(email.id, { newTagId: tagB.id });

    expect(status).toBe(200);
    expect(body.similarCount).toBe(1);
    expect(body.similarEmails).toEqual([expect.objectContaining({ id: similar.id })]);
  });

  it("accepts a tag the email was corrected to before", async () => {
    const email = await createTaggedEmail();

    for (const tag of [tagB, tagA, tagB]) {
      expect((await correct(email.id, { newTagId: tag.id })).status).toBe(200);
    }

    expect(await tagsOf(email.id)).toEqual([
      expect.objectContaining({ tagId: tagB.id, source: "user" }),
    ]);
    const corrections = await correctionsOf(email.id);
    expect(corrections.map((row) => row.newTagId)).toEqual([tagB.id, tagA.id]);
    expect(corrections[0].oldTagId).toBe(tagA.id);
  });

  it("applies to similar emails without re-correcting the original", async () => {
    const email = await createTaggedEmail();
    const similar = await createTaggedEmail();
    const other = await createUser();
    const foreign = await createTaggedEmail({}, other.id);

    for (const tag of [tagB, tagA, tagB]) {
      const { status, body } = await correct(email.id, {
        newTagId: tag.id,
        applyToSimilarIds: [similar.id, foreign.id],
      });
      expect(status).toBe(200);
      expect(body.appliedCount).toBe(1);
    }

    expect(await tagsOf(similar.id)).toEqual([
      expect.objectContaining({ tagId: tagB.id, source: "pattern" }),
    ]);
    expect((await correctionsOf(similar.id))[0]).toMatchObject({
      newTagId: tagB.id,
      appliedToSimilar: true,
    });
    for (const { id } of [email, foreign]) {
      expect(await tagsOf(id)).toEqual([expect.objectContaining({ tagId: tagA.id })]);
      expect(await correctionsOf(id)).toEqual([]);
    }
  });
});
