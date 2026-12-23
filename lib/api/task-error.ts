import { NextResponse } from "next/server";
import { reauthErrorResponse } from "@/lib/api/token-error";
import { TaskEmailNotFoundError, TaskManagerNotConnectedError } from "@/lib/services/create-task";

/** The response for a task-creation error the user can act on, or a generic 500. */
export function taskErrorResponse(error: unknown): NextResponse {
  const reauth = reauthErrorResponse(error);
  if (reauth) return reauth;

  if (error instanceof TaskEmailNotFoundError) {
    return NextResponse.json({ error: error.message }, { status: 404 });
  }
  if (error instanceof TaskManagerNotConnectedError) {
    return NextResponse.json({ error: error.message }, { status: 403 });
  }
  return NextResponse.json({ error: "Failed to create task" }, { status: 500 });
}
