import { NextResponse } from "next/server";
import { requestOrigin } from "@/lib/mobile-auth";
import { authorizationServerMetadata } from "@/lib/oauth/protocol";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return NextResponse.json(authorizationServerMetadata(requestOrigin(request)));
}
