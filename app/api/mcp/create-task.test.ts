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

import { db } from "@/db";
import { activityLog, asanaTasks, crewTasks, todoistTasks } from "@/db/schema";
import { getCurrentSession } from "@/lib/mobile-auth";
import {
  chooseTaskManager,
  connect,
  connectOAuth,
  createEmail,
  createUser,
  CREW_URL,
  stubProviders,
} from "@/lib/test-utils/task-managers";
import { POST } from "./route";

const TITLE = "Verify 2027 insurance";
const MANAGERS = ["asana", "todoist", "crew"] as const;
const TABLES = { asana: asanaTasks, todoist: todoistTasks, crew: crewTasks };
const URLS = {
  asana: "https://asana.example.com/task-1",
  todoist: "https://todoist.example.com/task-1",
  crew: `${CREW_URL}/tasks/task-1`,
};

let user: Awaited<ReturnType<typeof createUser>>;

async function createTask(args: Record<string, unknown>) {
  const response = await POST(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sift_create_task", arguments: args },
      }),
    })
  );
  return response.json();
}

async function expectToolError(args: Record<string, unknown>, ...parts: string[]) {
  const { result } = await createTask(args);
  expect(result.isError).toBe(true);
  for (const part of parts) expect(result.content[0].text).toContain(part);
}

function savedTasks(manager: (typeof MANAGERS)[number]) {
  const table = TABLES[manager];
  return db.select().from(table).where(eq(table.userId, user.id));
}

beforeEach(async () => {
  user = await createUser();
  vi.mocked(getCurrentSession).mockResolvedValue({ user: { id: user.id } });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sift_create_task", () => {
  describe.each(MANAGERS)("in %s", (manager) => {
    beforeEach(async () => {
      await chooseTaskManager(user.id, manager);
    });

    it("creates the task with the saved defaults and links it to the email", async () => {
      await connect(user.id, manager);
      const { created } = stubProviders();
      const email = await createEmail(user.id);

      const { result } = await createTask({
        emailId: email.id,
        title: TITLE,
        notes: "Call the front desk",
        dueDate: "2027-01-08",
      });

      expect(result.structuredContent).toEqual({
        status: "created",
        taskManager: manager,
        title: TITLE,
        url: URLS[manager],
      });
      const link = `https://mail.google.com/mail/?authuser=${encodeURIComponent(user.email)}#all/${email.threadId}`;
      const description =
        "From: Ascent PT <billing@ascent.example.com>\n" +
        "Subject: Verify your 2027 insurance\n" +
        `Email: ${link}\n\nCall the front desk\n\n---\nCreated from email in Sift`;
      const expected = {
        asana: {
          data: {
            name: TITLE,
            notes: description,
            workspace: "workspace-1",
            projects: ["project-1"],
            due_on: "2027-01-08",
            assignee: "asana-me",
          },
        },
        todoist: {
          content: TITLE,
          description,
          project_id: "project-1",
          due_date: "2027-01-08",
        },
        crew: { title: TITLE, description, dueDate: "2027-01-08", assignee: "user" },
      };
      expect(created.map(({ body }) => body)).toEqual([expected[manager]]);
      expect(await savedTasks(manager)).toEqual([
        expect.objectContaining({ emailId: email.id, taskName: TITLE }),
      ]);
      const log = await db.select().from(activityLog).where(eq(activityLog.userId, user.id));
      expect(log).toEqual([
        expect.objectContaining({ action: `create_${manager}_task`, emailId: email.id }),
      ]);
    });

    it("returns the existing task when asked again, even at the same time", async () => {
      await connect(user.id, manager);
      const { created } = stubProviders();
      const email = await createEmail(user.id);

      const overlapping = await Promise.all([
        createTask({ emailId: email.id, title: TITLE }),
        createTask({ emailId: email.id, title: TITLE }),
      ]);
      const later = await createTask({ emailId: email.id, title: "Something else" });

      expect(overlapping.map(({ result }) => result.structuredContent.status).sort()).toEqual([
        "already_exists",
        "created",
      ]);
      expect(later.result.structuredContent).toEqual({
        status: "already_exists",
        taskManager: manager,
        title: TITLE,
        url: URLS[manager],
      });
      expect(created).toHaveLength(1);
      expect(await savedTasks(manager)).toHaveLength(1);
    });

    it("says when it isn't connected", async () => {
      const { fetchMock } = stubProviders();
      const email = await createEmail(user.id);
      await expectToolError(
        { emailId: email.id, title: TITLE },
        "isn't connected to Sift",
        "Settings"
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("says when the connection has expired", async () => {
      await connect(user.id, manager);
      stubProviders({ status: 401 });
      const email = await createEmail(user.id);
      await expectToolError({ emailId: email.id, title: TITLE }, "has expired", "Settings");
      expect(await savedTasks(manager)).toEqual([]);
    });

    it("reports other failures without recording a task", async () => {
      await connect(user.id, manager);
      stubProviders({ status: 503 });
      const email = await createEmail(user.id);
      await expectToolError({ emailId: email.id, title: TITLE }, "check their task manager");
      expect(await savedTasks(manager)).toEqual([]);
    });

    it("gives up on a task manager that never answers, and a later call still works", async () => {
      await connect(user.id, manager);
      const email = await createEmail(user.id);
      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockReturnValue(AbortSignal.abort(new DOMException("Timed out", "TimeoutError")));
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init?: RequestInit) =>
          init?.signal?.aborted ? Promise.reject(init.signal.reason) : new Promise(() => {})
        )
      );
      await expectToolError({ emailId: email.id, title: TITLE }, "check their task manager");
      expect(await savedTasks(manager)).toEqual([]);

      timeout.mockRestore();
      stubProviders();
      const { result } = await createTask({ emailId: email.id, title: TITLE });
      expect(result.structuredContent.status).toBe("created");
    });
  });

  it("uses Asana when no task manager was chosen", async () => {
    await connect(user.id, "asana");
    stubProviders();
    const email = await createEmail(user.id);
    const { result } = await createTask({ emailId: email.id, title: TITLE });
    expect(result.structuredContent.taskManager).toBe("asana");
  });

  it("works for an archived email", async () => {
    await connect(user.id, "asana");
    stubProviders();
    const email = await createEmail(user.id, { archivedAt: new Date() });
    const { result } = await createTask({ emailId: email.id, title: TITLE });
    expect(result.structuredContent.status).toBe("created");
  });

  it("doesn't count a task in another task manager as existing", async () => {
    await connect(user.id, "asana");
    stubProviders();
    const email = await createEmail(user.id);
    await db.insert(todoistTasks).values({
      userId: user.id,
      emailId: email.id,
      todoistTaskId: "other",
      taskName: "Other",
    });
    const { result } = await createTask({ emailId: email.id, title: TITLE });
    expect(result.structuredContent.status).toBe("created");
  });

  it("reports deleted, unknown and other users' emails as not found", async () => {
    await connect(user.id, "asana");
    const { fetchMock } = stubProviders();
    const deleted = await createEmail(user.id, { deletedAt: new Date() });
    const foreign = await createEmail((await createUser()).id);

    for (const emailId of [deleted.id, foreign.id, crypto.randomUUID()]) {
      await expectToolError({ emailId, title: TITLE }, "Email not found");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await savedTasks("asana")).toEqual([]);
  });

  it("says when Asana has no default workspace", async () => {
    await connectOAuth(user.id, "asana");
    const { created } = stubProviders();
    const email = await createEmail(user.id);
    await expectToolError(
      { emailId: email.id, title: TITLE },
      "No default Asana workspace",
      "Settings"
    );
    expect(created).toEqual([]);
  });

  it("says when Asana access has expired and can't be refreshed", async () => {
    await connectOAuth(user.id, "asana", { expires_at: 1, refresh_token: null });
    const { fetchMock } = stubProviders();
    const email = await createEmail(user.id);
    await expectToolError(
      { emailId: email.id, title: TITLE },
      "Sift's access to Asana has expired",
      "Reconnect Asana"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["no emailId", { emailId: undefined }],
    ["no title", { title: undefined }],
    ["a blank title", { title: "  " }],
    ["a title that isn't text", { title: 5 }],
    ["a title that's too long", { title: "x".repeat(501) }],
    ["a due date in words", { dueDate: "Friday" }],
    ["a date that doesn't exist", { dueDate: "2027-02-30" }],
    ["an impossible month", { dueDate: "2027-13-01" }],
    ["an unknown argument", { project: "Home" }],
  ])("rejects %s", async (_label, change) => {
    await connect(user.id, "asana");
    const { fetchMock } = stubProviders();
    const email = await createEmail(user.id);
    const body = await createTask({ emailId: email.id, title: TITLE, ...change });
    expect(body.error ?? body.result.isError).toBeTruthy();
    expect(body.result?.structuredContent).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
