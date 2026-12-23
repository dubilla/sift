import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api/with-auth";
import { revokeConnection } from "@/lib/oauth/store";

export const DELETE = withAuth(
  async (_request, user, { params }: { params: { id: string } }) => {
    if (!(await revokeConnection(user.id, params.id))) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  }
);
