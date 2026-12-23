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
import { activityLog, asanaSettings, asanaTasks } from "@/db/schema";
import { getCurrentSession } from "@/lib/mobile-auth";
import {
  connect,
  connectOAuth,
  createEmail,
  createUser,
  stubProviders,
} from "@/lib/test-utils/task-managers";
import { POST } from "./route";

const TASK = { name: "Test Task", workspaceGid: "workspace-9" };

let userId: string;

function post(body: unknown) {
  return POST(
    new Request("http://localhost/api/asana/tasks", {
      method: "POST",
      body: JSON.stringify(body),
    })
  );
}

function savedTasks() {
  return db.select().from(asanaTasks).where(eq(asanaTasks.userId, userId));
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

describe("POST /api/asana/tasks", () => {
  it("returns 401 when user is not authenticated", async () => {
    vi.mocked(getCurrentSession).mockResolvedValue(null);
    const response = await post(TASK);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  });

  it.each([
    ["task name", { workspaceGid: "workspace-9" }, "Task name is required"],
    ["workspace", { name: "Test Task" }, "Workspace is required"],
  ])("returns 400 when %s is missing", async (_label, body, error) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
  });

  it("creates the task, assigns it to the user and links it to the email", async () => {
    await connect(userId, "asana");
    const { created } = stubProviders();
    const email = await createEmail(userId);

    const response = await post({
      ...TASK,
      notes: "Notes",
      projectGid: "project-9",
      dueOn: "2027-01-08",
      emailId: email.id,
    });

    const url = "https://asana.example.com/task-1";
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      task: { gid: "task-1", name: "Test Task", url },
    });
    expect(created).toEqual([
      {
        url: "https://app.asana.com/api/1.0/tasks",
        authorization: "Bearer asana-token",
        body: {
          data: {
            name: "Test Task",
            notes: "Notes",
            workspace: "workspace-9",
            projects: ["project-9"],
            due_on: "2027-01-08",
            assignee: "asana-me",
          },
        },
      },
    ]);
    expect(await savedTasks()).toEqual([
      expect.objectContaining({
        emailId: email.id,
        asanaTaskGid: "task-1",
        asanaTaskUrl: url,
        taskName: "Test Task",
      }),
    ]);
    const log = await db.select().from(activityLog).where(eq(activityLog.userId, userId));
    expect(log).toEqual([
      expect.objectContaining({ action: "create_asana_task", emailId: email.id }),
    ]);
  });

  it("creates a task without an email or optional fields", async () => {
    await connect(userId, "asana");
    const { created } = stubProviders();
    expect((await post(TASK)).status).toBe(200);
    expect(created[0].body).toEqual({
      data: { name: "Test Task", workspace: "workspace-9", assignee: "asana-me" },
    });
    expect(await savedTasks()).toEqual([expect.objectContaining({ emailId: null })]);
  });

  it("returns 404 and creates nothing for another user's email", async () => {
    await connect(userId, "asana");
    const { fetchMock } = stubProviders();
    const email = await createEmail((await createUser()).id);
    const response = await post({ ...TASK, emailId: email.id });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Email not found" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await savedTasks()).toEqual([]);
  });

  it("fetches and stores the assignee when it isn't saved yet", async () => {
    await connectOAuth(userId, "asana");
    const { created } = stubProviders();
    expect((await post(TASK)).status).toBe(200);
    expect(created[0].body.data.assignee).toBe("asana-fetched");
    const [settings] = await db
      .select()
      .from(asanaSettings)
      .where(eq(asanaSettings.userId, userId));
    expect(settings.asanaUserGid).toBe("asana-fetched");
  });

  it("creates the task unassigned when the assignee can't be fetched", async () => {
    await connectOAuth(userId, "asana");
    const { created } = stubProviders({ asanaUserStatus: 500 });
    expect((await post(TASK)).status).toBe(200);
    expect(created[0].body.data).not.toHaveProperty("assignee");
  });

  it("returns 403 when Asana is not connected", async () => {
    const { fetchMock } = stubProviders();
    const response = await post(TASK);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Asana not connected" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [401, "Asana rejects the saved token", 401],
    [500, "task creation fails", 503],
  ])("returns %i when %s", async (expected, _label, status) => {
    await connect(userId, "asana");
    stubProviders({ status });
    expect((await post(TASK)).status).toBe(expected);
    expect(await savedTasks()).toEqual([]);
  });
});
