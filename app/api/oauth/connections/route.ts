import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api/with-auth";
import { listConnections } from "@/lib/oauth/store";

export const GET = withAuth(async (_request, user) => {
  return NextResponse.json({ connections: await listConnections(user.id) });
});
