// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => {
  const { createPgliteDb } = await import("@/lib/test-utils/pglite-db");
  const db = await createPgliteDb();
  const execute = db.execute.bind(db);
  // postgres-js returns raw rows as an array; PGlite wraps them in { rows }
  const executeRows = async (query: Parameters<typeof execute>[0]) => (await execute(query)).rows;
  return { db: Object.assign(db, { execute: executeRows }) };
});
vi.mock("@/lib/mobile-auth", () => ({ getCurrentSession: vi.fn() }));
vi.mock("@/lib/services/sync", () => ({
  describeFreshness: vi.fn(async () => ({ lastSyncedAt: null, emailsAwaitingTag: 0 })),
  refreshInbox: vi.fn(async () => ({ lastSyncedAt: null, emailsAwaitingTag: 0 })),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { db } from "@/db";
import { classificationCorrections, emails, emailTags, tags } from "@/db/schema";
import { getCurrentSession } from "@/lib/mobile-auth";
import { classifyEmail } from "@/lib/services/classifier";
import { createEmail, createUser } from "@/lib/test-utils/task-managers";
import { POST } from "./route";

type Email = typeof emails.$inferSelect;

const FROM = "First Bank <alerts@firstbank.example.com>";

const tagIds: Record<string, string> = {};
let userId: string;

async function createTagged(
  values: Partial<typeof emails.$inferInsert> = {},
  tag = "archivable",
  owner = userId
) {
  const email = await createEmail(owner, { from: FROM, subject: "Your payment is due", ...values });
  await db
    .insert(emailTags)
    .values({ emailId: email.id, tagId: tagIds[tag], source: "llm", confidence: 0.9 });
  return email;
}

async function callTool(name: string, args: Record<string, unknown>) {
  const response = await POST(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    })
  );
  return response.json();
}

async function correct(email: Email, tag: string) {
  const body = await callTool("sift_correct_tag", {
    threadId: email.threadId,
    latestEmailId: email.id,
    tag,
  });
  return body.result.structuredContent;
}

async function listedThreadIds(tag: string) {
  const body = await callTool("sift_list_threads", { tag });
  return body.result.structuredContent.threads.map((t: { threadId: string }) => t.threadId);
}

async function tagNames(emailId: string) {
  const rows = await db
    .select({ name: tags.name })
    .from(emailTags)
    .innerJoin(tags, eq(emailTags.tagId, tags.id))
    .where(eq(emailTags.emailId, emailId));
  return rows.map((row) => row.name);
}

function correctionsOf(emailId: string) {
  return db
    .select()
    .from(classificationCorrections)
    .where(eq(classificationCorrections.emailId, emailId));
}

function classify(subject: string) {
  return classifyEmail(
    {
      id: crypto.randomUUID(),
      to: null,
      from: FROM,
      subject,
      snippet: null,
      listId: null,
      isNoreply: true,
      hasUnsubscribe: false,
      recipientCount: 1,
    },
    "key",
    userId
  );
}

beforeAll(async () => {
  for (const name of ["archivable", "quick_action"]) {
    const [tag] = await db.insert(tags).values({ name, displayName: name }).returning();
    tagIds[name] = tag.id;
  }
});

beforeEach(async () => {
  userId = (await createUser()).id;
  vi.mocked(getCurrentSession).mockResolvedValue({ user: { id: userId } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sift_correct_tag", () => {
  it("moves the whole thread to the new tag", async () => {
    const older = await createTagged({ date: new Date("2026-03-01") });
    const latest = await createTagged({ threadId: older.threadId, date: new Date("2026-03-02") });

    expect(await correct(latest, "quick_action")).toEqual({
      threadId: latest.threadId,
      status: "corrected",
      subject: "Your payment is due",
      oldTag: "archivable",
      newTag: "quick_action",
      emailsUpdated: 2,
      similarWithDifferentTag: 0,
    });
    expect(await listedThreadIds("archivable")).toEqual([]);
    expect(await listedThreadIds("quick_action")).toEqual([latest.threadId]);
  });

  it("counts similar inbox emails with a different tag without changing them", async () => {
    const email = await createTagged();
    const similar = await createTagged({ subject: "Payment due tomorrow" });
    const untagged = await createEmail(userId, { from: FROM, subject: "Payment due today" });
    await createTagged({ subject: "Payment due Friday" }, "quick_action");
    await createTagged({ subject: "Payment due Monday", archivedAt: new Date() });
    await createTagged({ subject: "Earn cash back this summer" });

    expect(await correct(email, "quick_action")).toMatchObject({ similarWithDifferentTag: 2 });
    expect(await tagNames(similar.id)).toEqual(["archivable"]);
    expect(await tagNames(untagged.id)).toEqual([]);
  });

  it("teaches Sift to tag similar mail, and only that, the same way", async () => {
    const reachedLlm = vi.fn().mockRejectedValue(new Error("no network"));
    vi.stubGlobal("fetch", reachedLlm);
    const email = await createTagged();

    await correct(email, "quick_action");

    expect(await classify("Reminder: your payment is due tomorrow")).toMatchObject({
      tag: "quick_action",
      source: "pattern",
    });
    expect(reachedLlm).not.toHaveBeenCalled();
    const unrelated = await classify("Earn cash back this summer").catch(() => null);
    expect(unrelated?.source).not.toBe("pattern");
  });

  it("follows the latest correction when a thread goes back and forth", async () => {
    const email = await createTagged();

    for (const tag of ["quick_action", "archivable", "quick_action"]) {
      expect(await correct(email, tag)).toMatchObject({ status: "corrected", newTag: tag });
      expect(await tagNames(email.id)).toEqual([tag]);
      expect(await classify("Payment due tomorrow")).toMatchObject({ tag, source: "pattern" });
    }
    expect(await correctionsOf(email.id)).toHaveLength(2);
  });

  it("skips a thread with a newer message as changed", async () => {
    const listed = await createTagged({ date: new Date("2026-03-01") });
    const newer = await createTagged({
      threadId: listed.threadId,
      subject: "Re: Your payment is due",
      date: new Date("2026-03-02"),
    });

    expect(await correct(listed, "quick_action")).toEqual({
      threadId: listed.threadId,
      status: "changed",
      subject: "Re: Your payment is due",
      reason: expect.stringContaining("left alone"),
    });
    expect(await tagNames(listed.id)).toEqual(["archivable"]);
    expect(await tagNames(newer.id)).toEqual(["archivable"]);
  });

  it("skips a thread that left the inbox as changed", async () => {
    const email = await createTagged({ archivedAt: new Date() });

    expect(await correct(email, "quick_action")).toMatchObject({
      status: "changed",
      reason: "It had already left the inbox.",
    });
    expect(await tagNames(email.id)).toEqual(["archivable"]);
  });

  it("reports another user's thread as not found and changes nothing", async () => {
    const other = await createUser();
    const email = await createTagged({}, "archivable", other.id);

    expect(await correct(email, "quick_action")).toEqual({
      threadId: email.threadId,
      status: "not_found",
      reason: expect.any(String),
    });
    expect(await tagNames(email.id)).toEqual(["archivable"]);
    expect(await correctionsOf(email.id)).toEqual([]);
  });

  it.each(["urgent", "unclassified"])("rejects the tag %s with the valid names", async (tag) => {
    const email = await createTagged();

    const body = await callTool("sift_correct_tag", {
      threadId: email.threadId,
      latestEmailId: email.id,
      tag,
    });

    expect(body.error.message).toContain(`Unknown tag "${tag}"`);
    expect(body.error.message).toContain("archivable");
    expect(body.error.message).toContain("quick_action");
    expect(await tagNames(email.id)).toEqual(["archivable"]);
  });
});
