import { PROVIDER_TIMEOUT_MS, ProviderUnauthorizedError } from "./provider-error";

const TODOIST_API_BASE = "https://api.todoist.com/api/v1";

export interface TodoistProject {
  id: string;
  name: string;
}

export interface TodoistTask {
  id: string;
  content: string;
  url: string;
}

async function todoistFetch<T>(
  accessToken: string,
  endpoint: string,
  options?: RequestInit
): Promise<T> {
  const response = await fetch(`${TODOIST_API_BASE}${endpoint}`, {
    ...options,
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...options?.headers,
    },
  });

  if (!response.ok) {
    const error = await response.text();
    console.error(`Todoist API error (${response.status}):`, error);
    const message = `Todoist API error: ${error}`;
    throw response.status === 401
      ? new ProviderUnauthorizedError(message)
      : new Error(message);
  }

  return response.json();
}

export async function getProjects(
  accessToken: string
): Promise<TodoistProject[]> {
  const response = await todoistFetch<TodoistProject[] | { results: TodoistProject[] }>(accessToken, "/projects");
  return Array.isArray(response) ? response : response.results;
}

export interface CreateTaskParams {
  content: string;
  description?: string;
  projectId?: string;
  dueDate?: string; // YYYY-MM-DD format
}

export async function createTask(
  accessToken: string,
  params: CreateTaskParams
): Promise<TodoistTask> {
  const requestBody: Record<string, string | undefined> = {
    content: params.content,
  };

  if (params.description) {
    requestBody.description = params.description;
  }

  if (params.projectId) {
    requestBody.project_id = params.projectId;
  }

  if (params.dueDate) {
    requestBody.due_date = params.dueDate;
  }

  return todoistFetch<TodoistTask>(accessToken, "/tasks", {
    method: "POST",
    body: JSON.stringify(requestBody),
  });
}
