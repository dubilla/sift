// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => {
  const { createPgliteDb } = await import("@/lib/test-utils/pglite-db");
  return { db: await createPgliteDb() };
});
vi.mock("@/lib/mobile-auth", () => ({ getCurrentSession: vi.fn() }));
vi.mock("@/lib/services/token", () => ({ getValidAccessToken: vi.fn(async () => "token") }));
vi.mock("@/lib/services/gmail", () => ({
  archiveEmail: vi.fn(),
  batchArchiveEmails: vi.fn(),
  GMAIL_BATCH_SIZE: 1000,
}));

import { db } from "@/db";
import { activityLog, emails } from "@/db/schema";
import { getCurrentSession } from "@/lib/mobile-auth";
import { batchArchiveEmails } from "@/lib/services/gmail";
import { getValidAccessToken } from "@/lib/services/token";
import { createEmail, createUser } from "@/lib/test-utils/task-managers";
import { POST } from "./route";

let userId: string;
let threadId: string;
const fetchMock = vi.fn();

const createThreadEmail = (values: Partial<typeof emails.$inferInsert> = {}) =>
  createEmail(userId, {
    threadId,
    hasUnsubscribe: true,
    unsubscribeUrl: "https://example.com/unsubscribe",
    ...values,
  });

const unsubscribe = (id: string) =>
  POST(
    new Request(`http://localhost/api/emails/${id}/unsubscribe`, {
      method: "POST",
      body: JSON.stringify({ openedInClient: true }),
    }),
    { params: { id } }
  );

async function isArchived(id: string) {
  const [row] = await db.select().from(emails).where(eq(emails.id, id));
  return row.archivedAt !== null;
}

async function actions(id: string) {
  const rows = await db.select().from(activityLog).where(eq(activityLog.emailId, id));
  return rows.map((row) => row.action).sort();
}

beforeEach(async () => {
  userId = (await createUser()).id;
  threadId = crypto.randomUUID();
  vi.mocked(getCurrentSession).mockResolvedValue({ user: { id: userId } });
  vi.mocked(getValidAccessToken).mockResolvedValue("token");
  vi.mocked(batchArchiveEmails).mockReset().mockResolvedValue(undefined);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /api/emails/[id]/unsubscribe with openedInClient", () => {
  it.each(["https://example.com/unsubscribe", "mailto:unsub@example.com"])(
    "archives the whole thread without requesting %s",
    async (unsubscribeUrl) => {
      const earlier = await createThreadEmail();
      const latest = await createThreadEmail({ unsubscribeUrl });
      const otherThread = await createThreadEmail({ threadId: crypto.randomUUID() });

      const response = await unsubscribe(latest.id);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await isArchived(earlier.id)).toBe(true);
      expect(await isArchived(latest.id)).toBe(true);
      expect(await isArchived(otherThread.id)).toBe(false);
      expect(await actions(latest.id)).toEqual(["archive", "unsubscribe"]);
      expect(await actions(earlier.id)).toEqual(["archive"]);
    }
  );

  it.each(["https://example.com/unsubscribe", "mailto:unsub@example.com"])(
    "archives only the email when it has no thread, without requesting %s",
    async (unsubscribeUrl) => {
      const email = await createThreadEmail({ threadId: null, unsubscribeUrl });
      const other = await createThreadEmail({ threadId: null });

      const response = await unsubscribe(email.id);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await isArchived(email.id)).toBe(true);
      expect(await isArchived(other.id)).toBe(false);
      expect(await actions(email.id)).toEqual(["unsubscribe"]);
    }
  );

  it("returns 500 and archives nothing when Gmail fails", async () => {
    vi.mocked(batchArchiveEmails).mockRejectedValue(new Error("Gmail is down"));
    const email = await createThreadEmail();

    const response = await unsubscribe(email.id);

    expect(response.status).toBe(500);
    expect(await isArchived(email.id)).toBe(false);
  });

  it("returns 404 for another user's email", async () => {
    const email = await createThreadEmail();
    vi.mocked(getCurrentSession).mockResolvedValue({ user: { id: (await createUser()).id } });

    const response = await unsubscribe(email.id);

    expect(response.status).toBe(404);
    expect(await isArchived(email.id)).toBe(false);
  });
});
