import { taskErrorResponse } from "@/lib/api/task-error";
import { getCurrentSession } from "@/lib/mobile-auth";
import { createCrewTask } from "@/lib/services/create-task";
import { NextResponse } from "next/server";

export async function POST(request: Request) {
  try {
    const session = await getCurrentSession(request);

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const { title, description, dueDate, assignee, emailId } = body;

    if (!title || typeof title !== "string" || !title.trim()) {
      return NextResponse.json(
        { error: "Task title is required" },
        { status: 400 }
      );
    }

    const task = await createCrewTask(session.user.id, {
      title: title.trim(),
      description,
      dueDate,
      assignee,
      emailId,
    });

    return NextResponse.json({
      success: true,
      task: {
        id: task.id,
        title: task.title,
        url: task.url,
      },
    });
  } catch (error) {
    console.error("Error in /api/crew/tasks:", error);
    return taskErrorResponse(error);
  }
}
