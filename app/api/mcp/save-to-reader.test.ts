// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => {
  const { createPgliteDb } = await import("@/lib/test-utils/pglite-db");
  return { db: await createPgliteDb() };
});
vi.mock("@/lib/mobile-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mobile-auth")>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/services/gmail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/gmail")>()),
  getFullEmail: vi.fn(),
  batchArchiveEmails: vi.fn(),
}));

import { db } from "@/db";
import { activityLog, emails, readerSettings } from "@/db/schema";
import { getCurrentSession } from "@/lib/mobile-auth";
import { getFullEmail } from "@/lib/services/gmail";
import { connectOAuth, createEmail, createUser } from "@/lib/test-utils/task-managers";
import { POST } from "./route";

let user: Awaited<ReturnType<typeof createUser>>;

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

const save = (...emailIds: unknown[]) => callTool("sift_save_to_reader", { emailIds });

async function expectToolError(emailIds: string[], ...parts: string[]) {
  const { result } = await save(...emailIds);
  expect(result.isError).toBe(true);
  for (const part of parts) expect(result.content[0].text).toContain(part);
}

/** Stands in for Reader: one document per URL. `respond` can answer a request first. */
function stubReader(respond: (body: any, attempt: number) => Response | null = () => null) {
  const documents = new Map<string, any>();
  const requests: { authorization: string | null; body: any }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: RequestInit) => {
      if (String(input) !== "https://readwise.io/api/v3/save/") {
        throw new Error(`Unexpected request to ${input}`);
      }
      const body = JSON.parse(String(init?.body));
      requests.push({ authorization: new Headers(init?.headers).get("authorization"), body });
      const response = respond(body, requests.length);
      if (response) return response;

      const existing = documents.has(body.url);
      if (!existing) documents.set(body.url, body);
      const id = encodeURIComponent(body.url.split("/").pop());
      return Response.json(
        { id, url: `https://read.readwise.io/read/${id}` },
        { status: existing ? 200 : 201 }
      );
    })
  );
  return { documents, requests };
}

const readerUrl = (email: { threadId: string | null }) =>
  `https://read.readwise.io/read/${email.threadId}`;

function savesLogged() {
  return db.select().from(activityLog).where(eq(activityLog.userId, user.id));
}

async function connectReader() {
  await db.insert(readerSettings).values({ userId: user.id, accessToken: "reader-token" });
}

const unauthorized = () => Object.assign(new Error("Invalid Credentials"), { status: 401 });

beforeEach(async () => {
  user = await createUser();
  vi.mocked(getCurrentSession).mockResolvedValue({ user: { id: user.id } });
  vi.mocked(getFullEmail)
    .mockReset()
    .mockImplementation(
      async (_token, id) => ({ bodyHtml: `<p>Body of ${id}</p>`, bodyText: "" }) as any
    );
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sift_save_to_reader", () => {
  describe("with Reader and Google connected", () => {
    beforeEach(async () => {
      await connectReader();
      await connectOAuth(user.id, "google");
    });

    it("saves exactly the chosen emails in full, without returning their bodies", async () => {
      const { requests } = stubReader();
      const first = await createEmail(user.id, {
        from: "Latent Space <swyx@latent.example.com>",
        subject: "The agent issue",
      });
      const second = await createEmail(user.id, { subject: "Pay trends" });
      await createEmail(user.id, { subject: "Not chosen" });

      const { result } = await save(first.id, second.id);

      expect(result.structuredContent).toEqual({
        totals: { saved: 2, not_found: 0, failed: 0 },
        emails: [
          { emailId: first.id, status: "saved", subject: "The agent issue", url: readerUrl(first) },
          { emailId: second.id, status: "saved", subject: "Pay trends", url: readerUrl(second) },
        ],
      });
      expect(JSON.stringify(result)).not.toContain("Body of");
      expect(requests).toHaveLength(2);
      expect(requests[0]).toEqual({
        authorization: "Token reader-token",
        body: {
          url: `https://mail.google.com/mail/u/0/#all/${first.threadId}`,
          html: `<p>Body of ${first.externalId}</p>`,
          title: "The agent issue",
          tags: ["latent.example.com"],
          location: "new",
        },
      });
      expect((await savesLogged()).map(({ action, emailId }) => [action, emailId])).toEqual(
        expect.arrayContaining([
          ["save_to_reader", first.id],
          ["save_to_reader", second.id],
        ])
      );
    });

    it("escapes a plain-text body", async () => {
      vi.mocked(getFullEmail).mockResolvedValue({ bodyHtml: "", bodyText: "a < b & c" } as any);
      const { requests } = stubReader();
      const email = await createEmail(user.id);

      await save(email.id);

      expect(requests[0].body.html).toBe("<pre>a &lt; b &amp; c</pre>");
    });

    it("saves an email that is already archived", async () => {
      stubReader();
      const email = await createEmail(user.id, { archivedAt: new Date() });

      const { result } = await save(email.id);

      expect(result.structuredContent.totals).toEqual({ saved: 1, not_found: 0, failed: 0 });
    });

    it("leaves the thread in the inbox, so it can be archived next", async () => {
      stubReader();
      const email = await createEmail(user.id);

      await save(email.id);
      const [saved] = await db.select().from(emails).where(eq(emails.id, email.id));
      expect(saved.archivedAt).toBeNull();

      const { result } = await callTool("sift_archive_threads", {
        threads: [{ threadId: email.threadId, latestEmailId: email.id }],
      });
      expect(result.structuredContent.totals.archived).toBe(1);
    });

    it("keeps one copy when an email is saved twice", async () => {
      const { documents } = stubReader();
      const email = await createEmail(user.id);

      await save(email.id);
      const { result } = await save(email.id);

      expect(documents.size).toBe(1);
      expect(result.structuredContent.emails).toEqual([
        {
          emailId: email.id,
          status: "saved",
          subject: email.subject,
          url: readerUrl(email),
          alreadyInReader: true,
        },
      ]);
    });

    it("sends nothing for another user's email or a deleted one", async () => {
      const { requests } = stubReader();
      const theirs = await createEmail((await createUser()).id, { subject: "Private" });
      const deleted = await createEmail(user.id, { deletedAt: new Date(), subject: "Gone" });

      const { result } = await save(theirs.id, deleted.id);

      expect(result.structuredContent.totals).toEqual({ saved: 0, not_found: 2, failed: 0 });
      expect(JSON.stringify(result)).not.toMatch(/Private|Gone/);
      expect(requests).toHaveLength(0);
      expect(getFullEmail).not.toHaveBeenCalled();
    });

    it("reports a mixed batch in order and carries on past failures", async () => {
      const unreadable = await createEmail(user.id, { subject: "Unreadable" });
      const refused = await createEmail(user.id, { subject: "Refused" });
      const good = await createEmail(user.id, { subject: "Good" });
      const missing = crypto.randomUUID();
      vi.mocked(getFullEmail).mockImplementation(async (_token, id) => {
        if (id === unreadable.externalId) throw new Error("Gmail is down");
        return { bodyHtml: "<p>Hi</p>", bodyText: "" } as any;
      });
      stubReader((body) =>
        body.title === "Refused" ? Response.json({}, { status: 500 }) : null
      );

      const { result } = await save(unreadable.id, missing, refused.id, good.id);

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        totals: { saved: 1, not_found: 1, failed: 2 },
        emails: [
          {
            emailId: unreadable.id,
            status: "failed",
            subject: "Unreadable",
            reason: expect.stringContaining("Gmail"),
          },
          { emailId: missing, status: "not_found", reason: expect.any(String) },
          {
            emailId: refused.id,
            status: "failed",
            subject: "Refused",
            reason: expect.stringContaining("Reader didn't confirm"),
          },
          { emailId: good.id, status: "saved", subject: "Good", url: readerUrl(good) },
        ],
      });
      expect((await savesLogged()).map((entry) => entry.emailId)).toEqual([good.id]);
    });

    it("waits out a short rate limit", async () => {
      const { requests } = stubReader((_body, attempt) =>
        attempt === 1 ? new Response("", { status: 429, headers: { "Retry-After": "1" } }) : null
      );
      const email = await createEmail(user.id);

      const { result } = await save(email.id);

      expect(result.structuredContent.totals.saved).toBe(1);
      expect(requests).toHaveLength(2);
    });

    it("stops calling Reader when the rate limit is too long to wait out", async () => {
      const { requests } = stubReader((_body, attempt) =>
        attempt === 2 ? new Response("", { status: 429, headers: { "Retry-After": "45" } }) : null
      );
      const batch = [];
      for (let i = 0; i < 3; i++) batch.push(await createEmail(user.id));

      const { result } = await save(...batch.map(({ id }) => id));

      expect(result.structuredContent.totals).toEqual({ saved: 1, not_found: 0, failed: 2 });
      expect(result.structuredContent.emails[2].reason).toContain("45 seconds");
      expect(requests).toHaveLength(2);
    });

    it("fails the rest when it runs out of time", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { requests } = stubReader(() => {
        vi.setSystemTime(Date.now() + 26_000);
        return null;
      });
      const first = await createEmail(user.id);
      const second = await createEmail(user.id);

      const { result } = await save(first.id, second.id);

      expect(result.structuredContent.totals).toEqual({ saved: 1, not_found: 0, failed: 1 });
      expect(result.structuredContent.emails[1].reason).toContain("ran out of time");
      expect(requests).toHaveLength(1);
    });

    it("says to update the token when Reader rejects it", async () => {
      stubReader(() => new Response("", { status: 401 }));
      const email = await createEmail(user.id);

      await expectToolError([email.id], "nothing was saved", "update the access token");
      expect(await savesLogged()).toHaveLength(0);
    });

    it("says to reconnect Google when Gmail rejects the access token", async () => {
      vi.mocked(getFullEmail).mockRejectedValue(unauthorized());
      const { requests } = stubReader();
      const email = await createEmail(user.id);

      await expectToolError([email.id], "nothing was saved", "Re-connect Google Account");
      expect(requests).toHaveLength(0);
    });

    it("still reports what was saved when Google access ends partway", async () => {
      const first = await createEmail(user.id);
      const second = await createEmail(user.id);
      vi.mocked(getFullEmail)
        .mockResolvedValueOnce({ bodyHtml: "<p>Hi</p>", bodyText: "" } as any)
        .mockRejectedValue(unauthorized());
      stubReader();

      const { result } = await save(first.id, second.id);

      expect(result.structuredContent.totals).toEqual({ saved: 1, not_found: 0, failed: 1 });
      expect(result.structuredContent.emails[1].reason).toContain("Re-connect Google Account");
    });

    it("accepts 20 emails", async () => {
      stubReader();
      const ids = [];
      for (let i = 0; i < 20; i++) ids.push((await createEmail(user.id)).id);

      const { result } = await save(...ids);

      expect(result.structuredContent.totals.saved).toBe(20);
    });
  });

  it("says to connect Reader when it isn't connected", async () => {
    await connectOAuth(user.id, "google");
    const { requests } = stubReader();
    const email = await createEmail(user.id);

    await expectToolError([email.id], "isn't connected", "connect Readwise Reader");
    expect(requests).toHaveLength(0);
    expect(getFullEmail).not.toHaveBeenCalled();
  });

  it("says to reconnect Google when its access has expired", async () => {
    await connectReader();
    await connectOAuth(user.id, "google", { expires_at: 1, refresh_token: null });
    const { requests } = stubReader();
    const email = await createEmail(user.id);

    await expectToolError([email.id], "Google has expired", "Re-connect Google Account");
    expect(requests).toHaveLength(0);
  });

  it.each([
    ["no emails", { emailIds: [] }, "1 to 20"],
    ["more than 20", { emailIds: Array.from({ length: 21 }, (_, i) => `e${i}`) }, "1 to 20"],
    ["a missing list", {}, "1 to 20"],
    ["a blank ID", { emailIds: [" "] }, "non-empty"],
    ["a repeated ID", { emailIds: ["a", "a"] }, "more than once"],
    ["a tag", { emailIds: ["a"], tag: "Newsletters" }, "tag"],
  ])("rejects %s", async (_label, args, message) => {
    const { requests } = stubReader();

    const body = await callTool("sift_save_to_reader", args);

    expect(JSON.stringify(body)).toContain(message);
    expect(body.error ?? body.result.isError).toBeTruthy();
    expect(requests).toHaveLength(0);
  });
});
