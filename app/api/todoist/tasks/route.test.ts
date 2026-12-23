// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => {
  const { createPgliteDb } = await import("@/lib/test-utils/pglite-db");
  return { db: await createPgliteDb() };
});
vi.mock("@/lib/mobile-auth", () => ({ getCurrentSession: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { db } from "@/db";
import { activityLog, todoistTasks } from "@/db/schema";
import { getCurrentSession } from "@/lib/mobile-auth";
import { connect, createEmail, createUser, stubProviders } from "@/lib/test-utils/task-managers";
import { POST } from "./route";

const TASK = { content: "Test Task" };

let userId: string;

function post(body: unknown) {
  return POST(
    new Request("http://localhost/api/todoist/tasks", {
      method: "POST",
      body: JSON.stringify(body),
    })
  );
}

function savedTasks() {
  return db.select().from(todoistTasks).where(eq(todoistTasks.userId, userId));
}

beforeEach(async () => {
  userId = (await createUser()).id;
  vi.mocked(getCurrentSession).mockResolvedValue({ user: { id: userId } });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /api/todoist/tasks", () => {
  it("returns 401 when user is not authenticated", async () => {
    vi.mocked(getCurrentSession).mockResolvedValue(null);
    const response = await post(TASK);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  });

  it("returns 400 when task content is missing", async () => {
    const response = await post({ description: "Notes" });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Task content is required" });
  });

  it("creates the task and links it to the email", async () => {
    await connect(userId, "todoist");
    const { created } = stubProviders();
    const email = await createEmail(userId);

    const response = await post({
      ...TASK,
      description: "Notes",
      projectId: "project-9",
      dueDate: "2027-01-08",
      emailId: email.id,
    });

    const url = "https://todoist.example.com/task-1";
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      task: { id: "task-1", content: "Test Task", url },
    });
    expect(created).toEqual([
      {
        url: "https://api.todoist.com/api/v1/tasks",
        authorization: "Bearer todoist-token",
        body: {
          content: "Test Task",
          description: "Notes",
          project_id: "project-9",
          due_date: "2027-01-08",
        },
      },
    ]);
    expect(await savedTasks()).toEqual([
      expect.objectContaining({
        emailId: email.id,
        todoistTaskId: "task-1",
        todoistTaskUrl: url,
        taskName: "Test Task",
      }),
    ]);
    const log = await db.select().from(activityLog).where(eq(activityLog.userId, userId));
    expect(log).toEqual([
      expect.objectContaining({ action: "create_todoist_task", emailId: email.id }),
    ]);
  });

  it("creates a task without an email or optional fields", async () => {
    await connect(userId, "todoist");
    const { created } = stubProviders();
    expect((await post(TASK)).status).toBe(200);
    expect(created[0].body).toEqual({ content: "Test Task" });
    expect(await savedTasks()).toEqual([expect.objectContaining({ emailId: null })]);
  });

  it("returns 404 and creates nothing for another user's email", async () => {
    await connect(userId, "todoist");
    const { fetchMock } = stubProviders();
    const email = await createEmail((await createUser()).id);
    const response = await post({ ...TASK, emailId: email.id });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Email not found" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await savedTasks()).toEqual([]);
  });

  it("returns 403 when Todoist is not connected", async () => {
    const { fetchMock } = stubProviders();
    const response = await post(TASK);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Todoist not connected" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [401, "Todoist rejects the saved token", 401],
    [500, "task creation fails", 503],
  ])("returns %i when %s", async (expected, _label, status) => {
    await connect(userId, "todoist");
    stubProviders({ status });
    expect((await post(TASK)).status).toBe(expected);
    expect(await savedTasks()).toEqual([]);
  });
});
