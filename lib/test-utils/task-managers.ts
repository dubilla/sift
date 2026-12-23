import { vi } from "vitest";
import { db } from "@/db";
import {
  accounts,
  asanaSettings,
  crewSettings,
  emails,
  todoistSettings,
  users,
  userSettings,
} from "@/db/schema";
import type { TaskManager } from "@/lib/services/create-task";

export const CREW_URL = "https://crew.example.com";

export async function createUser() {
  const [user] = await db
    .insert(users)
    .values({ email: `${crypto.randomUUID()}@example.com` })
    .returning();
  return user;
}

export async function createEmail(
  userId: string,
  values: Partial<typeof emails.$inferInsert> = {}
) {
  const [email] = await db
    .insert(emails)
    .values({
      id: crypto.randomUUID(),
      externalId: crypto.randomUUID(),
      threadId: crypto.randomUUID(),
      userId,
      from: "Ascent PT <billing@ascent.example.com>",
      subject: "Verify your 2027 insurance",
      date: new Date(),
      ...values,
    })
    .returning();
  return email;
}

export async function chooseTaskManager(userId: string, taskManager: TaskManager) {
  await db.insert(userSettings).values({ userId, taskManager });
}

export async function connectOAuth(
  userId: string,
  provider: "asana" | "todoist" | "google",
  values: Partial<typeof accounts.$inferInsert> = {}
) {
  await db.insert(accounts).values({
    userId,
    type: "oauth",
    provider,
    providerAccountId: crypto.randomUUID(),
    access_token: `${provider}-token`,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    ...values,
  });
}

/** Connects a task manager and saves the defaults Settings would. */
export async function connect(userId: string, taskManager: TaskManager) {
  if (taskManager === "crew") {
    await db.insert(crewSettings).values({ userId, baseUrl: CREW_URL, apiToken: "crew-token" });
    return;
  }
  await connectOAuth(userId, taskManager);
  if (taskManager === "asana") {
    await db.insert(asanaSettings).values({
      userId,
      asanaUserGid: "asana-me",
      defaultWorkspaceGid: "workspace-1",
      defaultProjectGid: "project-1",
    });
  } else {
    await db.insert(todoistSettings).values({ userId, defaultProjectId: "project-1" });
  }
}

/** Stands in for all three task managers' APIs. `status` fails every task creation. */
export function stubProviders({ status = 200, asanaUserStatus = 200 } = {}) {
  const created: { url: string; authorization: string; body: any }[] = [];
  const fetchMock = vi.fn(async (input: any, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/users/me")) {
      return Response.json({ data: { gid: "asana-fetched" } }, { status: asanaUserStatus });
    }
    if (init?.method !== "POST" || !url.endsWith("/tasks")) {
      throw new Error(`Unexpected request to ${url}`);
    }
    const body = JSON.parse(String(init.body));
    created.push({
      url,
      authorization: new Headers(init.headers).get("authorization") ?? "",
      body,
    });
    if (status !== 200) return Response.json({ error: "failed" }, { status });

    const id = `task-${created.length}`;
    if (url.startsWith("https://app.asana.com/")) {
      return Response.json({
        data: { gid: id, name: body.data.name, permalink_url: `https://asana.example.com/${id}` },
      });
    }
    if (url.startsWith("https://api.todoist.com/")) {
      return Response.json({
        id,
        content: body.content,
        url: `https://todoist.example.com/${id}`,
      });
    }
    return Response.json({ task: { id, title: body.title } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { created, fetchMock };
}
