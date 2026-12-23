import { NextResponse } from "next/server";
import { requestOrigin } from "@/lib/mobile-auth";
import { protectedResourceMetadata } from "@/lib/oauth/protocol";

export const dynamic = "force-dynamic";

// Clients look here with the MCP server's path appended (RFC 9728), or without it.
export async function GET(request: Request, { params }: { params: { path?: string[] } }) {
  const path = params.path?.join("/");
  if (path !== undefined && path !== "api/mcp") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json(protectedResourceMetadata(requestOrigin(request)));
}
