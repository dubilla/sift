import { taskErrorResponse } from "@/lib/api/task-error";
import { getCurrentSession } from "@/lib/mobile-auth";
import { createTodoistTask } from "@/lib/services/create-task";
import { NextResponse } from "next/server";

export async function POST(request: Request) {
  try {
    const session = await getCurrentSession(request);

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const { content, description, projectId, dueDate, emailId } = body;

    if (!content) {
      return NextResponse.json(
        { error: "Task content is required" },
        { status: 400 }
      );
    }

    const task = await createTodoistTask(session.user.id, {
      content,
      description,
      projectId,
      dueDate,
      emailId,
    });

    return NextResponse.json({
      success: true,
      task: {
        id: task.id,
        content: task.content,
        url: task.url,
      },
    });
  } catch (error) {
    console.error("Error in /api/todoist/tasks:", error);
    return taskErrorResponse(error);
  }
}
