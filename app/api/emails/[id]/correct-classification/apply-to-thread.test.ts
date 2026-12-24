// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => {
  const { createPgliteDb } = await import("@/lib/test-utils/pglite-db");
  const db = await createPgliteDb();
  const execute = db.execute.bind(db);
  // postgres-js returns raw rows as an array; PGlite wraps them in { rows }
  const executeRows = async (query: Parameters<typeof execute>[0]) => (await execute(query)).rows;
  return { db: Object.assign(db, { execute: executeRows }) };
});
vi.mock("@/lib/mobile-auth", () => ({ getCurrentSession: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { db } from "@/db";
import { classificationCorrections, emails, emailTags, tags } from "@/db/schema";
import { GET as getStats } from "@/app/api/emails/classify/route";
import { GET as getThreads } from "@/app/api/threads/route";
import { getCurrentSession } from "@/lib/mobile-auth";
import { createEmail, createUser } from "@/lib/test-utils/task-managers";
import { POST } from "./route";

type Tag = typeof tags.$inferSelect;

let userId: string;
let threadId: string;
let oldTag: Tag;
let newTag: Tag;

async function createTag() {
  const name = `tag_${crypto.randomUUID()}`;
  const [tag] = await db.insert(tags).values({ name, displayName: name }).returning();
  return tag;
}

async function createTaggedEmail(
  values: Partial<typeof emails.$inferInsert> = {},
  owner = userId
) {
  const email = await createEmail(owner, { threadId, ...values });
  await db
    .insert(emailTags)
    .values({ emailId: email.id, tagId: oldTag.id, source: "llm", confidence: 0.9 });
  return email;
}

async function move(emailId: string, body: Record<string, unknown>) {
  const response = await POST(
    new Request(`http://localhost/api/emails/${emailId}/correct-classification`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: emailId }) }
  );
  return { status: response.status, body: await response.json() };
}

async function tagIds(emailId: string) {
  const rows = await db.select().from(emailTags).where(eq(emailTags.emailId, emailId));
  return rows.map((row) => row.tagId);
}

function corrections(emailId: string) {
  return db
    .select()
    .from(classificationCorrections)
    .where(eq(classificationCorrections.emailId, emailId));
}

async function threadIdsUnder(tag: Tag) {
  const response = await getThreads(new Request(`http://localhost/api/threads?tag=${tag.name}`));
  const { threads } = await response.json();
  return threads.map((thread: { threadId: string }) => thread.threadId);
}

async function threadCount(tag: Tag) {
  const response = await getStats(new Request("http://localhost/api/emails/classify"));
  const stats = await response.json();
  return stats.tags.find((t: { id: string }) => t.id === tag.id).threadCount;
}

beforeEach(async () => {
  userId = (await createUser()).id;
  threadId = crypto.randomUUID();
  oldTag = await createTag();
  newTag = await createTag();
  vi.mocked(getCurrentSession).mockResolvedValue({ user: { id: userId } });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/emails/[id]/correct-classification with applyToThread", () => {
  it("re-tags every email in the thread and records a correction for each", async () => {
    const older = await createTaggedEmail({ subject: "First message" });
    const untagged = await createEmail(userId, { threadId });
    const latest = await createTaggedEmail();
    const extraTag = await createTag();
    await db
      .insert(emailTags)
      .values({ emailId: older.id, tagId: extraTag.id, source: "llm", confidence: 0.8 });

    const { status, body } = await move(latest.id, { newTagId: newTag.id, applyToThread: true });

    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, threadEmailsUpdated: 3 });
    for (const email of [older, untagged, latest]) {
      expect(await db.select().from(emailTags).where(eq(emailTags.emailId, email.id))).toEqual([
        expect.objectContaining({ tagId: newTag.id, source: "user", confidence: 1 }),
      ]);
    }
    expect(await corrections(latest.id)).toEqual([
      expect.objectContaining({
        userId,
        oldTagId: oldTag.id,
        newTagId: newTag.id,
        oldSource: "llm",
        appliedToSimilar: false,
      }),
    ]);
    expect(await corrections(untagged.id)).toEqual([
      expect.objectContaining({ oldTagId: null, newTagId: newTag.id, oldSource: null }),
    ]);
    const [olderCorrection] = await corrections(older.id);
    expect(olderCorrection.correctionContext).toMatchObject({ subject: "First message" });
  });

  it("takes the thread out of the old tag's list and count", async () => {
    await createTaggedEmail();
    const latest = await createTaggedEmail();
    const otherThread = await createTaggedEmail({ threadId: crypto.randomUUID() });
    expect(await threadIdsUnder(oldTag)).toHaveLength(2);
    expect(await threadCount(oldTag)).toBe(2);

    await move(latest.id, { newTagId: newTag.id, applyToThread: true });

    expect(await threadIdsUnder(oldTag)).toEqual([otherThread.threadId]);
    expect(await threadCount(oldTag)).toBe(1);
    expect(await threadIdsUnder(newTag)).toEqual([threadId]);
    expect(await threadCount(newTag)).toBe(1);
  });

  it("leaves archived, deleted, other-thread and other users' emails alone", async () => {
    const otherUser = await createUser();
    const untouched = [
      await createTaggedEmail({ archivedAt: new Date() }),
      await createTaggedEmail({ deletedAt: new Date() }),
      await createTaggedEmail({ threadId: crypto.randomUUID() }),
      await createTaggedEmail({}, otherUser.id),
    ];
    const latest = await createTaggedEmail();

    const { body } = await move(latest.id, { newTagId: newTag.id, applyToThread: true });

    expect(body.threadEmailsUpdated).toBe(1);
    for (const email of untouched) {
      expect(await tagIds(email.id)).toEqual([oldTag.id]);
      expect(await corrections(email.id)).toEqual([]);
    }
  });

  it("re-tags only the email itself when it has no thread id", async () => {
    const other = await createTaggedEmail({ threadId: null });
    const email = await createTaggedEmail({ threadId: null });

    const { body } = await move(email.id, { newTagId: newTag.id, applyToThread: true });

    expect(body.threadEmailsUpdated).toBe(1);
    expect(await tagIds(email.id)).toEqual([newTag.id]);
    expect(await tagIds(other.id)).toEqual([oldTag.id]);
  });

  it("moves a thread back to a tag it was moved to before", async () => {
    const older = await createTaggedEmail();
    const latest = await createTaggedEmail();
    const thirdTag = await createTag();

    for (const tag of [newTag, thirdTag, newTag]) {
      const { status } = await move(latest.id, { newTagId: tag.id, applyToThread: true });
      expect(status).toBe(200);
    }

    for (const email of [older, latest]) {
      expect(await tagIds(email.id)).toEqual([newTag.id]);
      const rows = await corrections(email.id);
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.newTagId === newTag.id)?.oldTagId).toBe(thirdTag.id);
    }
  });

  it("doesn't suggest the thread's own emails as similar", async () => {
    const listId = "billing.ascent.example.com";
    await createTaggedEmail({ listId });
    const similar = await createTaggedEmail({ listId, threadId: crypto.randomUUID() });
    const latest = await createTaggedEmail({ listId });

    const { body } = await move(latest.id, { newTagId: newTag.id, applyToThread: true });

    expect(body.similarEmails.map((email: { id: string }) => email.id)).toEqual([similar.id]);
    expect(body.similarCount).toBe(1);
  });

  it.each([{}, { applyToThread: false }])("re-tags only the one email with %j", async (flag) => {
    const older = await createTaggedEmail();
    const latest = await createTaggedEmail();

    const { status, body } = await move(latest.id, { newTagId: newTag.id, ...flag });

    expect(status).toBe(200);
    expect(body).not.toHaveProperty("threadEmailsUpdated");
    expect(await tagIds(latest.id)).toEqual([newTag.id]);
    expect(await corrections(latest.id)).toHaveLength(1);
    expect(await tagIds(older.id)).toEqual([oldTag.id]);
    expect(await corrections(older.id)).toEqual([]);
    expect(await threadIdsUnder(oldTag)).toEqual([threadId]);
  });
});
