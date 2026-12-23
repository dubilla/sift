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
import { activityLog, crewTasks } from "@/db/schema";
import { getCurrentSession } from "@/lib/mobile-auth";
import {
  connect,
  createEmail,
  createUser,
  CREW_URL,
  stubProviders,
} from "@/lib/test-utils/task-managers";
import { POST } from "./route";

const TASK = { title: "Test Task" };

let userId: string;

function post(body: unknown) {
  return POST(
    new Request("http://localhost/api/crew/tasks", {
      method: "POST",
      body: JSON.stringify(body),
    })
  );
}

function savedTasks() {
  return db.select().from(crewTasks).where(eq(crewTasks.userId, userId));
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

describe("POST /api/crew/tasks", () => {
  it("returns 401 when user is not authenticated", async () => {
    vi.mocked(getCurrentSession).mockResolvedValue(null);
    const response = await post(TASK);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  });

  it.each([{}, { title: "  " }, { title: 5 }])("returns 400 for %j", async (body) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Task title is required" });
  });

  it("creates the task and links it to the email", async () => {
    await connect(userId, "crew");
    const { created } = stubProviders();
    const email = await createEmail(userId);

    const response = await post({
      title: " Test Task ",
      description: "Notes",
      dueDate: "2027-01-08",
      assignee: "agent",
      emailId: email.id,
    });

    const url = `${CREW_URL}/tasks/task-1`;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      task: { id: "task-1", title: "Test Task", url },
    });
    expect(created).toEqual([
      {
        url: `${CREW_URL}/api/v1/tasks`,
        authorization: "Bearer crew-token",
        body: {
          title: "Test Task",
          description: "Notes",
          dueDate: "2027-01-08",
          assignee: "agent",
        },
      },
    ]);
    expect(await savedTasks()).toEqual([
      expect.objectContaining({
        emailId: email.id,
        crewTaskId: "task-1",
        crewTaskUrl: url,
        taskName: "Test Task",
      }),
    ]);
    const log = await db.select().from(activityLog).where(eq(activityLog.userId, userId));
    expect(log).toEqual([
      expect.objectContaining({ action: "create_crew_task", emailId: email.id }),
    ]);
  });

  it("creates a task without an email or optional fields", async () => {
    await connect(userId, "crew");
    const { created } = stubProviders();
    expect((await post(TASK)).status).toBe(200);
    expect(created[0].body).toEqual({ title: "Test Task", assignee: "user" });
    expect(await savedTasks()).toEqual([expect.objectContaining({ emailId: null })]);
  });

  it("returns 404 and creates nothing for another user's email", async () => {
    await connect(userId, "crew");
    const { fetchMock } = stubProviders();
    const email = await createEmail((await createUser()).id);
    const response = await post({ ...TASK, emailId: email.id });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Email not found" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await savedTasks()).toEqual([]);
  });

  it("returns 403 when Crew is not connected", async () => {
    const { fetchMock } = stubProviders();
    const response = await post(TASK);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Crew not connected" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [401, "Crew rejects the saved API key", 401],
    [500, "task creation fails", 503],
  ])("returns %i when %s", async (expected, _label, status) => {
    await connect(userId, "crew");
    stubProviders({ status });
    expect((await post(TASK)).status).toBe(expected);
    expect(await savedTasks()).toEqual([]);
  });
});
