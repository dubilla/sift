import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  activityLog,
  asanaSettings,
  asanaTasks,
  crewSettings,
  crewTasks,
  emails,
  todoistSettings,
  todoistTasks,
  users,
  userSettings,
} from "@/db/schema";
import { isReauthRequired } from "@/lib/api/token-error";
import * as asana from "@/lib/services/asana";
import * as crew from "@/lib/services/crew";
import { ProviderUnauthorizedError } from "@/lib/services/provider-error";
import * as todoist from "@/lib/services/todoist";
import { getValidAccessTokenForProvider } from "@/lib/services/token";
import { buildGmailThreadUrl } from "@/lib/utils/gmail-url";

export type TaskManager = "asana" | "todoist" | "crew";

export const TASK_MANAGER_NAMES: Record<TaskManager, string> = {
  asana: "Asana",
  todoist: "Todoist",
  crew: "Crew",
};

/** The email doesn't exist or isn't the caller's. The two are never told apart. */
export class TaskEmailNotFoundError extends Error {
  constructor() {
    super("Email not found");
  }
}

export class TaskManagerNotConnectedError extends Error {
  constructor(readonly taskManager: TaskManager) {
    super(`${TASK_MANAGER_NAMES[taskManager]} not connected`);
  }
}

export class AsanaWorkspaceMissingError extends Error {
  constructor() {
    super("No default Asana workspace");
  }
}

/** Carries the marker `reauthErrorResponse` looks for, so routes answer it with a 401. */
export class TaskManagerExpiredError extends Error {
  readonly code = "REAUTH_REQUIRED";
  readonly provider: TaskManager;

  constructor(readonly taskManager: TaskManager) {
    super(
      `Sift's access to ${TASK_MANAGER_NAMES[taskManager]} has expired. ` +
        "Open Settings to reconnect it."
    );
    this.provider = taskManager;
  }
}

type Writer = Pick<typeof db, "insert">;

export type AsanaTaskInput = {
  name: string;
  notes?: string;
  projectGid?: string;
  workspaceGid: string;
  dueOn?: string;
  emailId?: string | null;
};

export type TodoistTaskInput = todoist.CreateTaskParams & { emailId?: string | null };

export type CrewTaskInput = crew.CreateTaskParams & { emailId?: string | null };

export async function createAsanaTask(userId: string, input: AsanaTaskInput) {
  await assertOwnsEmail(userId, input.emailId);
  const connection = await connectAsana(userId);
  return saveAsanaTask(db, userId, connection, input);
}

export async function createTodoistTask(userId: string, input: TodoistTaskInput) {
  await assertOwnsEmail(userId, input.emailId);
  const accessToken = await getTaskManagerToken(userId, "todoist");
  return saveTodoistTask(db, userId, accessToken, input);
}

export async function createCrewTask(userId: string, input: CrewTaskInput) {
  await assertOwnsEmail(userId, input.emailId);
  const connection = await connectCrew(userId);
  return saveCrewTask(db, userId, connection, input);
}

export type EmailTaskInput = {
  emailId: string;
  title: string;
  notes?: string;
  dueDate?: string;
};

export type EmailTaskResult = {
  status: "created" | "already_exists";
  taskManager: TaskManager;
  title: string;
  url: string | null;
};

/**
 * Creates a task from an email in the user's chosen task manager, using their
 * saved defaults. An email that already has a task there keeps it, and that
 * task is returned instead.
 */
export async function createTaskFromEmail(
  userId: string,
  input: EmailTaskInput
): Promise<EmailTaskResult> {
  const [email] = await db
    .select({
      id: emails.id,
      externalId: emails.externalId,
      threadId: emails.threadId,
      from: emails.from,
      subject: emails.subject,
      userEmail: users.email,
    })
    .from(emails)
    .innerJoin(users, eq(users.id, emails.userId))
    .where(
      and(eq(emails.id, input.emailId), eq(emails.userId, userId), isNull(emails.deletedAt))
    )
    .limit(1);
  if (!email) throw new TaskEmailNotFoundError();

  const taskManager = await getTaskManager(userId);
  const existing = await findEmailTask(db, userId, email.id, taskManager);
  if (existing) return { status: "already_exists", taskManager, ...existing };

  const link = buildGmailThreadUrl(email.threadId ?? email.externalId, email.userEmail, "all");
  const description = [
    `From: ${email.from}\nSubject: ${email.subject || "(no subject)"}\nEmail: ${link}`,
    input.notes,
    "---\nCreated from email in Sift",
  ]
    .filter(Boolean)
    .join("\n\n");
  const save = await prepareEmailTask(userId, taskManager, { ...input, description });

  // The lock makes an overlapping retry wait, then find the first call's task.
  return db.transaction(async (tx) => {
    const lockKey = `create-task:${taskManager}:${userId}:${email.id}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

    const raced = await findEmailTask(tx, userId, email.id, taskManager);
    if (raced) return { status: "already_exists" as const, taskManager, ...raced };

    return { status: "created" as const, taskManager, ...(await save(tx)) };
  });
}

/** Does every lookup up front, so the returned function only creates and records the task. */
async function prepareEmailTask(
  userId: string,
  taskManager: TaskManager,
  task: EmailTaskInput & { description: string }
): Promise<(writer: Writer) => Promise<{ title: string; url: string | null }>> {
  const { emailId, title, description, dueDate } = task;

  if (taskManager === "crew") {
    const connection = await connectCrew(userId);
    return async (writer) => {
      const created = await saveCrewTask(writer, userId, connection, {
        title,
        description,
        dueDate,
        emailId,
      });
      return { title: created.title, url: created.url };
    };
  }

  if (taskManager === "todoist") {
    const accessToken = await getTaskManagerToken(userId, "todoist");
    const [settings] = await db
      .select({ projectId: todoistSettings.defaultProjectId })
      .from(todoistSettings)
      .where(eq(todoistSettings.userId, userId))
      .limit(1);
    return async (writer) => {
      const created = await saveTodoistTask(writer, userId, accessToken, {
        content: title,
        description,
        projectId: settings?.projectId ?? undefined,
        dueDate,
        emailId,
      });
      return { title, url: created.url };
    };
  }

  const connection = await connectAsana(userId);
  const [settings] = await db
    .select({
      workspaceGid: asanaSettings.defaultWorkspaceGid,
      projectGid: asanaSettings.defaultProjectGid,
    })
    .from(asanaSettings)
    .where(eq(asanaSettings.userId, userId))
    .limit(1);
  const workspaceGid = settings?.workspaceGid;
  if (!workspaceGid) throw new AsanaWorkspaceMissingError();
  return async (writer) => {
    const created = await saveAsanaTask(writer, userId, connection, {
      name: title,
      notes: description,
      projectGid: settings.projectGid ?? undefined,
      workspaceGid,
      dueOn: dueDate,
      emailId,
    });
    return { title, url: created.permalink_url };
  };
}

async function getTaskManager(userId: string): Promise<TaskManager> {
  const [settings] = await db
    .select({ taskManager: userSettings.taskManager })
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);
  const chosen = settings?.taskManager;
  return chosen === "todoist" || chosen === "crew" ? chosen : "asana";
}

async function findEmailTask(
  reader: Pick<typeof db, "select">,
  userId: string,
  emailId: string,
  taskManager: TaskManager
): Promise<{ title: string; url: string | null } | undefined> {
  if (taskManager === "crew") {
    const [task] = await reader
      .select({ title: crewTasks.taskName, url: crewTasks.crewTaskUrl })
      .from(crewTasks)
      .where(and(eq(crewTasks.userId, userId), eq(crewTasks.emailId, emailId)))
      .orderBy(desc(crewTasks.createdAt))
      .limit(1);
    return task;
  }
  if (taskManager === "todoist") {
    const [task] = await reader
      .select({ title: todoistTasks.taskName, url: todoistTasks.todoistTaskUrl })
      .from(todoistTasks)
      .where(and(eq(todoistTasks.userId, userId), eq(todoistTasks.emailId, emailId)))
      .orderBy(desc(todoistTasks.createdAt))
      .limit(1);
    return task;
  }
  const [task] = await reader
    .select({ title: asanaTasks.taskName, url: asanaTasks.asanaTaskUrl })
    .from(asanaTasks)
    .where(and(eq(asanaTasks.userId, userId), eq(asanaTasks.emailId, emailId)))
    .orderBy(desc(asanaTasks.createdAt))
    .limit(1);
  return task;
}

async function assertOwnsEmail(userId: string, emailId: unknown): Promise<void> {
  if (!emailId) return;
  if (typeof emailId !== "string") throw new TaskEmailNotFoundError();
  const [email] = await db
    .select({ id: emails.id })
    .from(emails)
    .where(and(eq(emails.id, emailId), eq(emails.userId, userId)))
    .limit(1);
  if (!email) throw new TaskEmailNotFoundError();
}

async function getTaskManagerToken(
  userId: string,
  taskManager: "asana" | "todoist"
): Promise<string> {
  try {
    return await getValidAccessTokenForProvider(userId, taskManager);
  } catch (error) {
    if (isReauthRequired(error)) throw new TaskManagerExpiredError(taskManager);
    if (
      error instanceof Error &&
      (error.message.includes(`No ${taskManager} account`) ||
        error.message.includes(`No ${taskManager} access token`))
    ) {
      throw new TaskManagerNotConnectedError(taskManager);
    }
    throw error;
  }
}

async function callTaskManager<T>(taskManager: TaskManager, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ProviderUnauthorizedError) throw new TaskManagerExpiredError(taskManager);
    throw error;
  }
}

type AsanaConnection = { accessToken: string; assigneeGid?: string };

async function connectAsana(userId: string): Promise<AsanaConnection> {
  const accessToken = await getTaskManagerToken(userId, "asana");
  const [settings] = await db
    .select({ asanaUserGid: asanaSettings.asanaUserGid })
    .from(asanaSettings)
    .where(eq(asanaSettings.userId, userId))
    .limit(1);
  if (settings?.asanaUserGid) return { accessToken, assigneeGid: settings.asanaUserGid };

  try {
    const { gid } = await asana.getCurrentUser(accessToken);
    if (settings) {
      await db
        .update(asanaSettings)
        .set({ asanaUserGid: gid })
        .where(eq(asanaSettings.userId, userId));
    } else {
      await db.insert(asanaSettings).values({ userId, asanaUserGid: gid });
    }
    return { accessToken, assigneeGid: gid };
  } catch (error) {
    // The task is still worth creating without an assignee.
    console.error("Error fetching Asana user GID:", error);
    return { accessToken };
  }
}

type CrewConnection = { baseUrl: string; apiToken: string };

async function connectCrew(userId: string): Promise<CrewConnection> {
  const [settings] = await db
    .select({ baseUrl: crewSettings.baseUrl, apiToken: crewSettings.apiToken })
    .from(crewSettings)
    .where(eq(crewSettings.userId, userId))
    .limit(1);
  if (!settings) throw new TaskManagerNotConnectedError("crew");
  return settings;
}

async function saveAsanaTask(
  writer: Writer,
  userId: string,
  { accessToken, assigneeGid }: AsanaConnection,
  { emailId, ...params }: AsanaTaskInput
) {
  const task = await callTaskManager("asana", () =>
    asana.createTask(accessToken, { ...params, assigneeGid })
  );
  await writer.insert(asanaTasks).values({
    userId,
    emailId: emailId || null,
    asanaTaskGid: task.gid,
    asanaTaskUrl: task.permalink_url,
    taskName: params.name,
  });
  await logTaskCreated(writer, userId, "asana", emailId);
  return task;
}

async function saveTodoistTask(
  writer: Writer,
  userId: string,
  accessToken: string,
  { emailId, ...params }: TodoistTaskInput
) {
  const task = await callTaskManager("todoist", () => todoist.createTask(accessToken, params));
  await writer.insert(todoistTasks).values({
    userId,
    emailId: emailId || null,
    todoistTaskId: task.id,
    todoistTaskUrl: task.url,
    taskName: params.content,
  });
  await logTaskCreated(writer, userId, "todoist", emailId);
  return task;
}

async function saveCrewTask(
  writer: Writer,
  userId: string,
  { baseUrl, apiToken }: CrewConnection,
  { emailId, ...params }: CrewTaskInput
) {
  const task = await callTaskManager("crew", () => crew.createTask(baseUrl, apiToken, params));
  await writer.insert(crewTasks).values({
    userId,
    emailId: emailId || null,
    crewTaskId: task.id,
    crewTaskUrl: task.url,
    taskName: task.title,
  });
  await logTaskCreated(writer, userId, "crew", emailId);
  return task;
}

async function logTaskCreated(
  writer: Writer,
  userId: string,
  taskManager: TaskManager,
  emailId?: string | null
): Promise<void> {
  await writer.insert(activityLog).values({
    id: crypto.randomUUID(),
    userId,
    action: `create_${taskManager}_task`,
    emailId: emailId || null,
  });
}
