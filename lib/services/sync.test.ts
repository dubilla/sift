// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gmail = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn() }));

vi.mock("@/db", async () => {
  const { createPgliteDb } = await import("@/lib/test-utils/pglite-db");
  return { db: await createPgliteDb() };
});
vi.mock("googleapis", () => ({
  google: {
    auth: { OAuth2: class { setCredentials() {} } },
    gmail: () => ({ users: { messages: gmail } }),
  },
}));
vi.mock("@/lib/services/token", () => ({ getValidAccessToken: vi.fn() }));
vi.mock("@/lib/services/classify-batch", () => ({
  classifyEmailsBatch: vi.fn(),
  classifyUntaggedBacklog: vi.fn(),
}));
vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));

import { waitUntil } from "@vercel/functions";
import { db } from "@/db";
import { emails, userStats } from "@/db/schema";
import { classifyEmailsBatch, classifyUntaggedBacklog } from "@/lib/services/classify-batch";
import { getValidAccessToken } from "@/lib/services/token";
import { createEmail, createUser } from "@/lib/test-utils/task-managers";
import { refreshInbox } from "./sync";

const MINUTE = 60_000;
let userId: string;

function mockInbox(...pages: string[][]) {
  gmail.list.mockImplementation(async ({ pageToken }: { pageToken?: string }) => {
    const index = Number(pageToken ?? 0);
    return {
      data: {
        messages: pages[index]?.map((id) => ({ id })),
        nextPageToken: index + 1 < pages.length ? String(index + 1) : undefined,
      },
    };
  });
}

async function setLastSynced(minutesAgo: number) {
  const lastSyncedAt = new Date(Date.now() - minutesAgo * MINUTE);
  await db.insert(userStats).values({ userId, lastSyncedAt });
  return lastSyncedAt;
}

const storedIds = async () =>
  (await db.select().from(emails).where(eq(emails.userId, userId))).map((e) => e.externalId).sort();

const markAttempted = async (_userId: string, ids: string[]) => {
  for (const id of ids) {
    await db.update(emails).set({ classificationAttemptedAt: new Date() }).where(eq(emails.id, id));
  }
  return { classified: ids.length, failed: 0, total: ids.length };
};

beforeEach(async () => {
  vi.resetAllMocks();
  userId = (await createUser()).id;
  vi.mocked(getValidAccessToken).mockResolvedValue("token");
  vi.mocked(classifyEmailsBatch).mockImplementation(markAttempted);
  gmail.get.mockImplementation(async ({ id }: { id: string }) => ({
    data: {
      id,
      threadId: `thread-${id}`,
      internalDate: String(Date.now()),
      payload: { headers: [{ name: "From", value: "news@example.com" }] },
    },
  }));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await Promise.all(vi.mocked(waitUntil).mock.calls.map(([promise]) => promise));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("refreshInbox", () => {
  it("stores and tags new mail before returning", async () => {
    const before = await setLastSynced(60);
    const id = crypto.randomUUID();
    mockInbox([id]);

    const result = await refreshInbox(userId);

    expect(await storedIds()).toEqual([id]);
    expect(result.emailsAwaitingTag).toBe(0);
    expect(result).not.toHaveProperty("syncWarning");
    expect(Date.parse(result.lastSyncedAt!)).toBeGreaterThan(before.getTime());
  });

  it("fetches details only for emails Sift doesn't have, looking back a day in exact seconds", async () => {
    const lastSyncedAt = await setLastSynced(60);
    const known = await createEmail(userId, { archivedAt: new Date() });
    const id = crypto.randomUUID();
    mockInbox([known.externalId, id]);

    await refreshInbox(userId);

    expect(gmail.get.mock.calls.map(([params]) => params.id)).toEqual([id]);
    const after = Math.floor(lastSyncedAt.getTime() / 1000) - 24 * 60 * 60;
    expect(gmail.list.mock.calls[0][0].q).toBe(`in:inbox after:${after}`);
  });

  it("skips Gmail when the last sync was under 2 minutes ago", async () => {
    const lastSyncedAt = await setLastSynced(1);

    const result = await refreshInbox(userId);

    expect(getValidAccessToken).not.toHaveBeenCalled();
    expect(result).toEqual({ lastSyncedAt: lastSyncedAt.toISOString(), emailsAwaitingTag: 0 });
  });

  it("records a sync that finds nothing, even for a user without stats", async () => {
    mockInbox([]);

    const result = await refreshInbox(userId);

    expect(result.lastSyncedAt).not.toBeNull();
    expect(gmail.list.mock.calls[0][0].q).toBe("in:inbox");
  });

  it("reads every page", async () => {
    await setLastSynced(60);
    const ids = [crypto.randomUUID(), crypto.randomUUID()].sort();
    mockInbox([ids[0]], [ids[1]]);

    await refreshInbox(userId);

    expect(await storedIds()).toEqual(ids);
  });

  it("shares one sync between simultaneous reads", async () => {
    await setLastSynced(60);
    mockInbox([crypto.randomUUID()]);

    await Promise.all([refreshInbox(userId), refreshInbox(userId)]);

    expect(gmail.list).toHaveBeenCalledTimes(1);
  });

  it("catches up on the backlog after the new mail", async () => {
    mockInbox([]);

    await refreshInbox(userId);
    await vi.mocked(waitUntil).mock.calls[0][0];

    expect(classifyUntaggedBacklog).toHaveBeenCalledWith(userId);
  });

  it("stops waiting for slow tagging and says how many emails are left", async () => {
    await setLastSynced(60);
    mockInbox([crypto.randomUUID()]);
    let finish!: () => void;
    vi.mocked(classifyEmailsBatch).mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({ classified: 1, failed: 0, total: 1 });
      })
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const reading = refreshInbox(userId);
    await vi.waitFor(() => expect(classifyEmailsBatch).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await reading;
    finish();

    expect(result.emailsAwaitingTag).toBe(1);
    expect(result).not.toHaveProperty("syncWarning");
  });

  it("warns when Gmail is still being read after the wait", async () => {
    const lastSyncedAt = await setLastSynced(60);
    let finish!: (value: unknown) => void;
    gmail.list.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const reading = refreshInbox(userId);
    await vi.waitFor(() => expect(gmail.list).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await reading;
    finish({ data: {} });

    expect(result.syncWarning).toContain("still fetching");
    expect(result.lastSyncedAt).toBe(lastSyncedAt.toISOString());
  });

  it("doesn't count a sync that ran out of time as finished, and lets the next read continue it", async () => {
    mockInbox([crypto.randomUUID()], [crypto.randomUUID()]);
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    gmail.get.mockImplementationOnce(async ({ id }: { id: string }) => {
      now.mockReturnValue(start + 31_000);
      return { data: { id, threadId: id, internalDate: String(start), payload: { headers: [] } } };
    });
    let finish!: () => void;
    vi.mocked(classifyEmailsBatch).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ classified: 1, failed: 0, total: 1 });
      })
    );

    const first = refreshInbox(userId);
    await vi.waitFor(() => expect(classifyEmailsBatch).toHaveBeenCalled());
    now.mockRestore();
    const second = await refreshInbox(userId);
    expect(await storedIds()).toHaveLength(2);
    expect(second.lastSyncedAt).not.toBeNull();
    expect(second).not.toHaveProperty("syncWarning");
    finish();
    expect((await first).syncWarning).toContain("still fetching");
  });

  it("still returns when tagging fails", async () => {
    mockInbox([crypto.randomUUID()]);
    vi.mocked(classifyEmailsBatch).mockRejectedValue(new Error("DB down"));

    const result = await refreshInbox(userId);

    expect(result.emailsAwaitingTag).toBe(1);
    expect(result.lastSyncedAt).not.toBeNull();
  });

  it("replaces a sync that hung", async () => {
    gmail.list.mockReturnValueOnce(new Promise(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const hung = refreshInbox(userId);
    await vi.waitFor(() => expect(gmail.list).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(61_000);
    expect((await hung).syncWarning).toContain("open Sift in a browser");
    vi.mocked(waitUntil).mockClear();
    mockInbox([]);

    const result = await refreshInbox(userId);

    expect(gmail.list).toHaveBeenCalledTimes(2);
    expect(result).not.toHaveProperty("syncWarning");
  });

  it.each([
    ["Gmail is down", () => gmail.list.mockRejectedValue(new Error("503")), "couldn't check Gmail"],
    [
      "Gmail rejects the token",
      () => gmail.list.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 })),
      "sign in again",
    ],
    [
      "the Google grant is dead",
      () => vi.mocked(getValidAccessToken).mockRejectedValue({ code: "REAUTH_REQUIRED" }),
      "sign in again",
    ],
  ])("returns the last sync time and a warning when %s", async (_label, fail, warning) => {
    const lastSyncedAt = await setLastSynced(60);
    fail();

    const result = await refreshInbox(userId);

    expect(result.lastSyncedAt).toBe(lastSyncedAt.toISOString());
    expect(result.syncWarning).toContain(warning);
  });
});
