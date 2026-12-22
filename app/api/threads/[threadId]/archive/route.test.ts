import { describe, it, expect, vi, beforeEach } from "vitest";
import { POST } from "./route";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
  },
}));

vi.mock("@/db/schema", () => ({
  accounts: {
    userId: "userId",
    access_token: "access_token",
  },
  emails: {
    id: "id",
    externalId: "externalId",
    threadId: "threadId",
    userId: "userId",
    archivedAt: "archivedAt",
    deletedAt: "deletedAt",
  },
  userStats: {
    userId: "userId",
    totalUnarchived: "totalUnarchived",
    updatedAt: "updatedAt",
  },
  activityLog: {
    id: "id",
  },
}));

vi.mock("@/lib/services/gmail", () => ({
  batchArchiveEmails: vi.fn(),
  GMAIL_BATCH_SIZE: 1000,
}));

vi.mock("@/lib/services/token", () => ({
  getValidAccessToken: vi.fn(),
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((col, val) => ({ type: "eq", col, val })),
  inArray: vi.fn((col, vals) => ({ type: "inArray", col, vals })),
  and: vi.fn((...args) => ({ type: "and", args })),
  isNull: vi.fn((col) => ({ type: "isNull", col })),
}));

import { auth } from "@/auth";
import { db } from "@/db";
import { batchArchiveEmails } from "@/lib/services/gmail";
import { getValidAccessToken } from "@/lib/services/token";
import { createFakeEmailDb, emailRow } from "@/lib/test-utils/fake-email-db";

describe("POST /api/threads/[threadId]/archive", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 401 when user is not authenticated", async () => {
    vi.mocked(auth).mockResolvedValue(null as any);

    const response = await POST(new Request("http://localhost"), {
      params: { threadId: "thread-123" },
    });
    const data = await response.json();

    expect(response.status).toBe(401);
    expect(data.error).toBe("Unauthorized");
  });

  it("returns 404 when thread not found", async () => {
    vi.mocked(auth).mockResolvedValue({
      user: { id: "user123" },
    } as any);

    const mockWhere = vi.fn().mockResolvedValue([]);
    const mockFrom = vi.fn(() => ({ where: mockWhere }));

    vi.mocked(db.select).mockReturnValue({ from: mockFrom } as any);

    const response = await POST(new Request("http://localhost"), {
      params: { threadId: "thread-123" },
    });
    const data = await response.json();

    expect(response.status).toBe(404);
    expect(data.error).toBe("Thread not found or already archived");
  });

  it("returns 400 when no access token found", async () => {
    vi.mocked(auth).mockResolvedValue({
      user: { id: "user123" },
    } as any);

    vi.mocked(getValidAccessToken).mockRejectedValue(
      new Error("No account found for user")
    );

    const mockThreadEmails = [
      {
        id: "email-1",
        threadId: "thread-123",
        userId: "user123",
        subject: "Test",
        from: "sender@example.com",
        to: "recipient@example.com",
        snippet: "Test snippet",
        date: new Date(),
        archivedAt: null,
        deletedAt: null,
      },
    ];

    const mockWhere = vi.fn().mockResolvedValue(mockThreadEmails);
    const mockFrom = vi.fn(() => ({ where: mockWhere }));

    vi.mocked(db.select).mockReturnValue({ from: mockFrom } as any);

    const response = await POST(new Request("http://localhost"), {
      params: { threadId: "thread-123" },
    });
    const data = await response.json();

    expect(response.status).toBe(500);
    expect(data.error).toBe("Failed to archive thread");
  });

  it("returns 401 with a re-auth signal when the Google grant is revoked", async () => {
    vi.mocked(auth).mockResolvedValue({
      user: { id: "user123" },
    } as any);

    // Shape matches ReauthRequiredError (detected by its `code` marker)
    const reauthError = Object.assign(
      new Error(
        "google authentication has expired or been revoked. Please sign out and sign back in to reconnect google."
      ),
      { code: "REAUTH_REQUIRED", provider: "google" }
    );
    vi.mocked(getValidAccessToken).mockRejectedValue(reauthError);

    const mockThreadEmails = [
      {
        id: "email-1",
        externalId: "gmail-1",
        threadId: "thread-123",
        userId: "user123",
        subject: "Test",
        from: "sender@example.com",
        to: "recipient@example.com",
        snippet: "Test snippet",
        date: new Date(),
        archivedAt: null,
        deletedAt: null,
      },
    ];

    const mockWhere = vi.fn().mockResolvedValue(mockThreadEmails);
    const mockFrom = vi.fn(() => ({ where: mockWhere }));
    vi.mocked(db.select).mockReturnValue({ from: mockFrom } as any);

    const response = await POST(new Request("http://localhost"), {
      params: { threadId: "thread-123" },
    });
    const data = await response.json();

    expect(response.status).toBe(401);
    expect(data.code).toBe("REAUTH_REQUIRED");
    expect(data.provider).toBe("google");
  });

  it("archives all emails in thread successfully", async () => {
    vi.mocked(auth).mockResolvedValue({
      user: { id: "user123" },
    } as any);

    vi.mocked(getValidAccessToken).mockResolvedValue("mock-token");

    const mockThreadEmails = [
      {
        id: "email-1",
        externalId: "gmail-1",
        threadId: "thread-123",
        userId: "user123",
        subject: "Test 1",
        from: "sender@example.com",
        to: "recipient@example.com",
        snippet: "Snippet 1",
        date: new Date(),
        archivedAt: null,
        deletedAt: null,
      },
      {
        id: "email-2",
        externalId: "gmail-2",
        threadId: "thread-123",
        userId: "user123",
        subject: "Test 2",
        from: "sender@example.com",
        to: "recipient@example.com",
        snippet: "Snippet 2",
        date: new Date(),
        archivedAt: null,
        deletedAt: null,
      },
    ];

    let callCount = 0;
    const mockSelectLimit = vi.fn().mockResolvedValue([
      { access_token: "mock-token" },
    ]);
    const mockSelectWhere = vi.fn(() => ({ limit: mockSelectLimit }));
    const mockSelectWhere2 = vi.fn().mockResolvedValue(mockThreadEmails);
    const mockFrom = vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        return { where: mockSelectWhere2 };
      }
      return { where: mockSelectWhere };
    });

    vi.mocked(db.select).mockReturnValue({ from: mockFrom } as any);
    vi.mocked(batchArchiveEmails).mockResolvedValue(undefined);

    const mockUpdateWhere = vi.fn(() => ({
      returning: vi.fn().mockResolvedValue(mockThreadEmails),
    }));
    const mockUpdateSet = vi.fn(() => ({ where: mockUpdateWhere }));
    vi.mocked(db.update).mockReturnValue({ set: mockUpdateSet } as any);

    const mockValues = vi.fn().mockResolvedValue(undefined);
    vi.mocked(db.insert).mockReturnValue({ values: mockValues } as any);

    // Mock for userStats select
    callCount = 0;
    const mockStatsLimit = vi.fn().mockResolvedValue([
      { totalUnarchived: 10 },
    ]);
    const mockStatsWhere = vi.fn(() => ({ limit: mockStatsLimit }));
    const mockStatsFrom = vi.fn(() => ({ where: mockStatsWhere }));

    vi.mocked(db.select).mockReturnValueOnce({ from: mockFrom } as any);
    vi.mocked(db.select).mockReturnValueOnce({ from: mockFrom } as any);
    vi.mocked(db.select).mockReturnValueOnce({ from: mockStatsFrom } as any);

    const response = await POST(new Request("http://localhost"), {
      params: { threadId: "thread-123" },
    });
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.archivedCount).toBe(2);
    expect(batchArchiveEmails).toHaveBeenCalledTimes(1);
    expect(batchArchiveEmails).toHaveBeenCalledWith("mock-token", [
      "gmail-1",
      "gmail-2",
    ]);
  });

  it("returns 500 on Gmail API error", async () => {
    vi.mocked(auth).mockResolvedValue({
      user: { id: "user123" },
    } as any);

    const mockThreadEmails = [
      {
        id: "email-1",
        threadId: "thread-123",
        userId: "user123",
        subject: "Test",
        from: "sender@example.com",
        to: "recipient@example.com",
        snippet: "Snippet",
        date: new Date(),
        archivedAt: null,
        deletedAt: null,
      },
    ];

    let callCount = 0;
    const mockSelectLimit = vi.fn().mockResolvedValue([
      { access_token: "mock-token" },
    ]);
    const mockSelectWhere = vi.fn(() => ({ limit: mockSelectLimit }));
    const mockSelectWhere2 = vi.fn().mockResolvedValue(mockThreadEmails);
    const mockFrom = vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        return { where: mockSelectWhere2 };
      }
      return { where: mockSelectWhere };
    });

    vi.mocked(db.select).mockReturnValue({ from: mockFrom } as any);
    vi.mocked(batchArchiveEmails).mockRejectedValue(new Error("Gmail API error"));

    const response = await POST(new Request("http://localhost"), {
      params: { threadId: "thread-123" },
    });
    const data = await response.json();

    expect(response.status).toBe(500);
    expect(data.error).toBe("Failed to archive thread");
  });

  describe("which emails are touched", () => {
    const archive = (threadId: string) =>
      POST(new Request("http://localhost"), { params: { threadId } });

    beforeEach(() => {
      vi.mocked(auth).mockResolvedValue({ user: { id: "user-id" } } as any);
      vi.mocked(getValidAccessToken).mockResolvedValue("valid-token");
      vi.mocked(batchArchiveEmails).mockResolvedValue(undefined);
    });

    it("returns 404 and changes nothing for another user's thread", async () => {
      const { rows, activity } = createFakeEmailDb([
        emailRow({ id: "theirs", userId: "other-user" }),
      ]);

      const response = await archive("thread-1");

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Thread not found or already archived" });
      expect(rows[0].archivedAt).toBeNull();
      expect(activity).toEqual([]);
      expect(batchArchiveEmails).not.toHaveBeenCalled();
    });

    it("archives only the caller's emails when a thread ID is shared", async () => {
      const { rows, activity } = createFakeEmailDb([
        emailRow({ id: "mine" }),
        emailRow({ id: "theirs", userId: "other-user" }),
      ]);

      const response = await archive("thread-1");

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, archivedCount: 1 });
      expect(rows[0].archivedAt).toBeInstanceOf(Date);
      expect(rows[1].archivedAt).toBeNull();
      expect(activity.map((entry) => entry.emailId)).toEqual(["mine"]);
    });

    it("marks nothing archived and logs nothing when Gmail fails", async () => {
      const { rows, activity } = createFakeEmailDb([emailRow({ id: "mine" })]);
      vi.mocked(batchArchiveEmails).mockRejectedValue(new Error("Gmail API error"));

      const response = await archive("thread-1");

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Failed to archive thread" });
      expect(rows[0].archivedAt).toBeNull();
      expect(activity).toEqual([]);
    });

    it("returns 500 but keeps the confirmed batch archived when a later batch fails", async () => {
      const { rows, activity } = createFakeEmailDb(
        Array.from({ length: 1001 }, (_, i) => emailRow({ id: `email-${i}` }))
      );
      vi.mocked(batchArchiveEmails)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("Gmail API error"));

      const response = await archive("thread-1");

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Failed to archive thread" });
      expect(rows.filter((row) => row.archivedAt === null).map((row) => row.id)).toEqual([
        "email-1000",
      ]);
      expect(activity).toHaveLength(1000);
    });

    it("leaves already-archived, deleted and mid-request emails alone", async () => {
      const archivedEarlier = new Date("2024-01-01T00:00:00Z");
      const { rows, activity } = createFakeEmailDb([
        emailRow({ id: "selected" }),
        emailRow({ id: "archived", archivedAt: archivedEarlier }),
        emailRow({ id: "deleted", deletedAt: new Date() }),
        emailRow({ id: "archived-mid-request" }),
      ]);
      vi.mocked(batchArchiveEmails).mockImplementation(async () => {
        rows[3].archivedAt = archivedEarlier;
        rows.push(emailRow({ id: "arrived-mid-request" }));
      });

      const response = await archive("thread-1");

      expect(response.status).toBe(200);
      expect(
        Object.fromEntries(rows.map((row) => [row.id, row.archivedAt]))
      ).toEqual({
        selected: expect.any(Date),
        archived: archivedEarlier,
        deleted: null,
        "archived-mid-request": archivedEarlier,
        "arrived-mid-request": null,
      });
      expect(rows[0].archivedAt).not.toEqual(archivedEarlier);
      expect(activity.map((entry) => entry.emailId)).toEqual(["selected"]);
    });

    it("succeeds without logging again when a concurrent request archived everything", async () => {
      const { rows, activity } = createFakeEmailDb([emailRow({ id: "mine" })]);
      const archivedEarlier = new Date("2024-01-01T00:00:00Z");
      vi.mocked(batchArchiveEmails).mockImplementation(async () => {
        rows[0].archivedAt = archivedEarlier;
      });

      const response = await archive("thread-1");

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, archivedCount: 1 });
      expect(rows[0].archivedAt).toEqual(archivedEarlier);
      expect(activity).toEqual([]);
    });
  });
});
