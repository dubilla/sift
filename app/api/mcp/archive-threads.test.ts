import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("@/lib/mobile-auth", () => ({ getCurrentSession: vi.fn() }));

vi.mock("@/db", () => ({
  db: { select: vi.fn(), update: vi.fn(), insert: vi.fn(), execute: vi.fn() },
}));

vi.mock("@/lib/services/token", () => ({ getValidAccessToken: vi.fn() }));

vi.mock("@/db/schema", () => ({
  emails: {
    id: "id",
    externalId: "externalId",
    userId: "userId",
    threadId: "threadId",
    subject: "subject",
    date: "date",
    archivedAt: "archivedAt",
    deletedAt: "deletedAt",
  },
  activityLog: {},
}));

vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm")>()),
  eq: (col: string, val: unknown) => ({ type: "eq", col, val }),
  inArray: (col: string, vals: unknown[]) => ({ type: "inArray", col, vals }),
  and: (...args: unknown[]) => ({ type: "and", args }),
  isNull: (col: string) => ({ type: "isNull", col }),
  desc: (col: string) => ({ type: "desc", col }),
}));

import { db } from "@/db";
import { getCurrentSession } from "@/lib/mobile-auth";
import { GMAIL_BATCH_SIZE } from "@/lib/services/gmail";
import { getValidAccessToken } from "@/lib/services/token";
import { createFakeEmailDb, emailRow, type EmailRow } from "@/lib/test-utils/fake-email-db";

const older = new Date("2024-01-14T00:00:00Z");
const newer = new Date("2024-01-16T00:00:00Z");

async function archive(args: unknown) {
  const response = await POST(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sift_archive_threads", arguments: args },
      }),
    })
  );
  return response.json();
}

const item = (threadId: string, latestEmailId: string) => ({ threadId, latestEmailId });

const archivedIds = (rows: EmailRow[]) => rows.filter((row) => row.archivedAt).map((row) => row.id);

const gmailIds = () =>
  vi.mocked(global.fetch).mock.calls.map(([, init]) => JSON.parse(init!.body as string).ids);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(getCurrentSession).mockResolvedValue({ user: { id: "user-id" } });
  vi.mocked(getValidAccessToken).mockResolvedValue("valid-token");
  global.fetch = vi.fn().mockResolvedValue({ ok: true });
});

describe("sift_archive_threads", () => {
  it("archives every message of the chosen threads, in Gmail and Sift, and nothing else", async () => {
    const { rows, activity } = createFakeEmailDb([
      emailRow({ id: "a1", threadId: "a", subject: "Digest", date: older }),
      emailRow({ id: "a2", threadId: "a", subject: "Re: Digest" }),
      emailRow({ id: "b1", threadId: "b", subject: "Sale" }),
      emailRow({ id: "c1", threadId: "c", subject: "Keep me" }),
    ]);

    const body = await archive({ threads: [item("b", "b1"), item("a", "a2")] });

    const expected = {
      totals: { archived: 2, changed: 0, not_found: 0, failed: 0 },
      threads: [
        { threadId: "b", status: "archived", subject: "Sale" },
        { threadId: "a", status: "archived", subject: "Re: Digest" },
      ],
    };
    expect(body.result.structuredContent).toEqual(expected);
    expect(JSON.parse(body.result.content[0].text)).toEqual(expected);
    expect(body.result.isError).toBeUndefined();
    expect(archivedIds(rows)).toEqual(["a1", "a2", "b1"]);
    expect(gmailIds()).toEqual([["gmail-b1", "gmail-a2", "gmail-a1"]]);
    expect(activity).toHaveLength(3);
    for (const emailId of ["a1", "a2", "b1"]) {
      expect(activity).toContainEqual(
        expect.objectContaining({ userId: "user-id", action: "archive", emailId })
      );
    }
  });

  it("skips a thread that got a new message after it was listed", async () => {
    const { rows, activity } = createFakeEmailDb([
      emailRow({ id: "a1", threadId: "a", subject: "Invoice" }),
      emailRow({ id: "a2", threadId: "a", subject: "Re: Invoice", date: newer }),
    ]);

    const body = await archive({ threads: [item("a", "a1")] });

    expect(body.result.structuredContent).toEqual({
      totals: { archived: 0, changed: 1, not_found: 0, failed: 0 },
      threads: [
        {
          threadId: "a",
          status: "changed",
          subject: "Re: Invoice",
          reason: expect.stringContaining("latest inbox message"),
        },
      ],
    });
    expect(archivedIds(rows)).toEqual([]);
    expect(activity).toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("leaves a message alone that arrives while archiving", async () => {
    const { rows } = createFakeEmailDb([emailRow({ id: "a1", threadId: "a" })]);
    vi.mocked(getValidAccessToken).mockImplementation(async () => {
      rows.push(emailRow({ id: "a2", threadId: "a", date: newer }));
      return "valid-token";
    });

    await archive({ threads: [item("a", "a1")] });

    expect(archivedIds(rows)).toEqual(["a1"]);
    expect(gmailIds()).toEqual([["gmail-a1"]]);
  });

  it("ignores newer messages that are already archived or deleted", async () => {
    createFakeEmailDb([
      emailRow({ id: "a1", threadId: "a" }),
      emailRow({ id: "a2", threadId: "a", date: newer, archivedAt: newer }),
      emailRow({ id: "a3", threadId: "a", date: newer, deletedAt: newer }),
    ]);

    const body = await archive({ threads: [item("a", "a1")] });

    expect(body.result.structuredContent.threads[0].status).toBe("archived");
    expect(gmailIds()).toEqual([["gmail-a1"]]);
  });

  it("treats the higher id as the latest when two messages have the same date", async () => {
    const { rows } = createFakeEmailDb([
      emailRow({ id: "a1", threadId: "a", date: newer }),
      emailRow({ id: "a2", threadId: "a", date: newer }),
    ]);

    const body = await archive({ threads: [item("a", "a2")] });

    expect(body.result.structuredContent.threads[0].status).toBe("archived");
    expect(archivedIds(rows)).toEqual(["a1", "a2"]);
  });

  it("reports a thread that already left the inbox as changed", async () => {
    createFakeEmailDb([emailRow({ id: "a1", threadId: "a", subject: "Done", archivedAt: older })]);

    const body = await archive({ threads: [item("a", "a1")] });

    expect(body.result.structuredContent.threads).toEqual([
      {
        threadId: "a",
        status: "changed",
        subject: "Done",
        reason: expect.stringContaining("already left the inbox"),
      },
    ]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("reports another user's thread as not found, without its subject", async () => {
    const { rows, activity } = createFakeEmailDb([
      emailRow({ id: "theirs", threadId: "a", userId: "other-user", subject: "Private" }),
    ]);

    const body = await archive({ threads: [item("a", "theirs")] });

    expect(body.result.structuredContent.totals.not_found).toBe(1);
    expect(body.result.structuredContent.threads[0].status).toBe("not_found");
    expect(JSON.stringify(body)).not.toContain("Private");
    expect(archivedIds(rows)).toEqual([]);
    expect(activity).toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("reports a Gmail failure and keeps the thread in the inbox", async () => {
    const { rows, activity } = createFakeEmailDb([
      emailRow({ id: "a1", threadId: "a", subject: "Digest" }),
    ]);
    vi.mocked(global.fetch).mockResolvedValue(new Response("Gmail is down", { status: 500 }));

    const body = await archive({ threads: [item("a", "a1")] });

    expect(body.result.structuredContent).toEqual({
      totals: { archived: 0, changed: 0, not_found: 0, failed: 1 },
      threads: [
        {
          threadId: "a",
          status: "failed",
          subject: "Digest",
          reason: expect.stringContaining("Gmail"),
        },
      ],
    });
    expect(archivedIds(rows)).toEqual([]);
    expect(activity).toEqual([]);
  });

  it("says to list a thread again when Gmail archives only part of it", async () => {
    const { rows } = createFakeEmailDb(
      Array.from({ length: GMAIL_BATCH_SIZE + 1 }, (_, i) =>
        emailRow({ id: `a-${i}`, threadId: "a", date: i === 0 ? newer : older })
      )
    );
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("Gmail is down", { status: 500 }));

    const body = await archive({ threads: [item("a", "a-0")] });

    expect(body.result.structuredContent.threads[0]).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("list the thread again before retrying"),
    });
    expect(archivedIds(rows)).toHaveLength(GMAIL_BATCH_SIZE);
  });

  it("handles each thread of a mixed batch on its own", async () => {
    const { rows, activity } = createFakeEmailDb([
      emailRow({ id: "changed-1", threadId: "changed" }),
      emailRow({ id: "changed-2", threadId: "changed", date: newer }),
      emailRow({ id: "theirs", threadId: "theirs", userId: "other-user" }),
      ...Array.from({ length: GMAIL_BATCH_SIZE }, (_, i) =>
        emailRow({ id: `ok-${i}`, threadId: "ok", date: i === 0 ? newer : older })
      ),
      emailRow({ id: "broken-1", threadId: "broken" }),
    ]);
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("Gmail is down", { status: 500 }));

    const body = await archive({
      threads: [
        item("changed", "changed-1"),
        item("theirs", "theirs"),
        item("ok", "ok-0"),
        item("broken", "broken-1"),
      ],
    });

    const { totals, threads } = body.result.structuredContent;
    expect(totals).toEqual({ archived: 1, changed: 1, not_found: 1, failed: 1 });
    expect(threads.map((thread: any) => [thread.threadId, thread.status])).toEqual([
      ["changed", "changed"],
      ["theirs", "not_found"],
      ["ok", "archived"],
      ["broken", "failed"],
    ]);
    const archivedThreads = rows.filter((row) => row.archivedAt).map((row) => row.threadId);
    expect(new Set(archivedThreads)).toEqual(new Set(["ok"]));
    expect(activity).toHaveLength(GMAIL_BATCH_SIZE);
  });

  it("accepts 100 threads", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `t${i}`);
    createFakeEmailDb(ids.map((id) => emailRow({ id: `${id}-latest`, threadId: id })));

    const body = await archive({ threads: ids.map((id) => item(id, `${id}-latest`)) });

    expect(body.result.structuredContent.totals.archived).toBe(100);
  });

  it.each([
    ["101 threads", { threads: Array.from({ length: 101 }, (_, i) => item(`t${i}`, "e")) }, "1 to 100"],
    ["no threads", { threads: [] }, "1 to 100"],
    ["a missing list", {}, "threads"],
    ["a tag instead of threads", { tag: "archivable" }, "tag"],
    ["a bare thread ID", { threads: ["a"] }, "latestEmailId"],
    ["a missing latestEmailId", { threads: [{ threadId: "a" }] }, "latestEmailId"],
    ["a non-string threadId", { threads: [{ threadId: 1, latestEmailId: "a1" }] }, "threadId"],
    ["an unknown field on a thread", { threads: [{ ...item("a", "a1"), force: true }] }, "force"],
    ["the same thread twice", { threads: [item("a", "a1"), item("a", "a2")] }, "more than once"],
  ])("rejects %s", async (_label, args, mentions) => {
    const body = await archive(args);

    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toContain(mentions);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("tells the user to reconnect when the Google token has expired", async () => {
    const { rows } = createFakeEmailDb([emailRow({ id: "a1", threadId: "a" })]);
    vi.mocked(getValidAccessToken).mockRejectedValue(
      Object.assign(new Error("expired"), { code: "REAUTH_REQUIRED", provider: "google" })
    );

    const body = await archive({ threads: [item("a", "a1")] });

    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("Re-connect Google Account");
    expect(archivedIds(rows)).toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("warns that some threads may be archived when it fails unexpectedly", async () => {
    createFakeEmailDb([emailRow({ id: "a1", threadId: "a" })]);
    vi.mocked(db.update).mockImplementation(() => {
      throw new Error("UPDATE secret");
    });

    const body = await archive({ threads: [item("a", "a1")] });

    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("may already be archived");
    expect(JSON.stringify(body)).not.toContain("secret");
  });
});
