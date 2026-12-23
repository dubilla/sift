import { taskErrorResponse } from "@/lib/api/task-error";
import { getCurrentSession } from "@/lib/mobile-auth";
import { createAsanaTask } from "@/lib/services/create-task";
import { NextResponse } from "next/server";

export async function POST(request: Request) {
  try {
    const session = await getCurrentSession(request);

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const { name, notes, projectGid, workspaceGid, dueOn, emailId } = body;

    if (!name) {
      return NextResponse.json(
        { error: "Task name is required" },
        { status: 400 }
      );
    }

    if (!workspaceGid) {
      return NextResponse.json(
        { error: "Workspace is required" },
        { status: 400 }
      );
    }

    const task = await createAsanaTask(session.user.id, {
      name,
      notes,
      projectGid,
      workspaceGid,
      dueOn,
      emailId,
    });

    return NextResponse.json({
      success: true,
      task: {
        gid: task.gid,
        name: task.name,
        url: task.permalink_url,
      },
    });
  } catch (error) {
    console.error("Error in /api/asana/tasks:", error);
    return taskErrorResponse(error);
  }
}
