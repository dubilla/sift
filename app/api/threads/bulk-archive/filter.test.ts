import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { POST } from "./route";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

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
}));

import { auth } from "@/auth";
import { db } from "@/db";
import { getValidAccessToken } from "@/lib/services/token";
import { createFakeEmailDb, emailRow } from "@/lib/test-utils/fake-email-db";

const dialect = new PgDialect();

const archive = (body: Record<string, unknown>) =>
  POST(
    new NextRequest("http://localhost:3000/api/threads/bulk-archive", {
      method: "POST",
      body: JSON.stringify(body),
    })
  );

const matchThreads = (...threadIds: string[]) =>
  vi.mocked(db.execute).mockResolvedValue(threadIds.map((threadId) => ({ threadId })) as any);

describe("/api/threads/bulk-archive with a search filter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(auth).mockResolvedValue({ user: { id: "user-id" } } as any);
    vi.mocked(getValidAccessToken).mockResolvedValue("valid-token");
    global.fetch = vi.fn().mockResolvedValue({ ok: true });
  });

  it("archives the whole of every matching thread and nothing else", async () => {
    const { rows } = createFakeEmailDb([
      emailRow({ id: "a1", threadId: "a" }),
      emailRow({ id: "a2", threadId: "a" }),
      emailRow({ id: "b1", threadId: "b" }),
      emailRow({ id: "c1", threadId: "c" }),
    ]);
    matchThreads("a", "b");

    const response = await archive({ q: "from:marketing@amazon.com", tag: null });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      archivedCount: 3,
      archivedThreadCount: 2,
      failedThreadCount: 0,
    });
    expect(rows.filter((row) => row.archivedAt).map((row) => row.id)).toEqual(["a1", "a2", "b1"]);
  });

  it("resolves matches with the caller's ID, search and tag", async () => {
    createFakeEmailDb([]);
    matchThreads();

    await archive({ q: "from:bob", tag: "newsletter" });

    const { sql, params } = dialect.sqlToQuery(vi.mocked(db.execute).mock.calls[0][0] as SQL);
    expect(sql).toMatch(/e\.user_id = \$1/);
    expect(sql).toMatch(/e\.archived_at IS NULL/);
    expect(sql).toMatch(/e\.deleted_at IS NULL/);
    expect(params[0]).toBe("user-id");
    expect(params).toEqual(expect.arrayContaining(["newsletter", "%bob%"]));
  });

  it("never touches another user's emails, even in a shared thread ID", async () => {
    const { rows, activity } = createFakeEmailDb([
      emailRow({ id: "mine" }),
      emailRow({ id: "theirs", userId: "other-user" }),
    ]);
    matchThreads("thread-1");

    await archive({ q: "sale" });

    expect(rows[0].archivedAt).toBeInstanceOf(Date);
    expect(rows[1].archivedAt).toBeNull();
    expect(activity.map((entry) => entry.emailId)).toEqual(["mine"]);
    const sent = JSON.parse(vi.mocked(global.fetch).mock.calls[0][1]!.body as string);
    expect(sent.ids).toEqual(["gmail-mine"]);
  });

  it("counts threads in a failed Gmail batch as failed and leaves them in the inbox", async () => {
    const { rows, activity } = createFakeEmailDb(
      Array.from({ length: 1200 }, (_, i) => emailRow({ id: `e${i}`, threadId: `t${i}` }))
    );
    matchThreads(...Array.from({ length: 1200 }, (_, i) => `t${i}`));
    vi.mocked(global.fetch)
      .mockResolvedValueOnce({ ok: true } as Response)
      .mockResolvedValueOnce({ ok: false, status: 500 } as Response);

    const response = await archive({ q: "sale" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      archivedCount: 1000,
      archivedThreadCount: 1000,
      failedThreadCount: 200,
    });
    expect(rows.slice(0, 1000).every((row) => row.archivedAt)).toBe(true);
    expect(rows.slice(1000).every((row) => row.archivedAt === null)).toBe(true);
    expect(activity).toHaveLength(1000);
  });

  it("counts a thread split across a good and a failed batch as failed", async () => {
    createFakeEmailDb(
      Array.from({ length: 1001 }, (_, i) =>
        emailRow({ id: `e${i}`, threadId: i < 999 ? `t${i}` : "split" })
      )
    );
    matchThreads(...Array.from({ length: 999 }, (_, i) => `t${i}`), "split");
    vi.mocked(global.fetch)
      .mockResolvedValueOnce({ ok: true } as Response)
      .mockResolvedValueOnce({ ok: false, status: 500 } as Response);

    const data = await (await archive({ q: "sale" })).json();

    expect(data).toMatchObject({ archivedThreadCount: 999, failedThreadCount: 1 });
  });

  it("succeeds with zero counts when nothing matches any more", async () => {
    createFakeEmailDb([]);
    matchThreads();

    const response = await archive({ q: "sale" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ archivedThreadCount: 0, failedThreadCount: 0 });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { q: "" },
    { q: "   ", tag: null },
    { q: null, tag: "" },
    { q: 5 },
    { q: "sale", tag: ["x"] },
  ])("rejects %j instead of archiving the whole inbox", async (body) => {
    const response = await archive(body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid search filter" });
    expect(db.execute).not.toHaveBeenCalled();
  });
});
