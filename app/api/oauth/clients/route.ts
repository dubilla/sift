import { NextResponse } from "next/server";
import { parseClientRegistration } from "@/lib/oauth/protocol";
import { registerClient } from "@/lib/oauth/store";

const MAX_BODY_LENGTH = 32_000;

/**
 * Dynamic client registration (RFC 7591). Open to anyone, so it grants nothing: a
 * client gets access only when a signed-in user approves it.
 */
export async function POST(request: Request) {
  const text = await request.text();
  let body: unknown = null;
  if (text.length <= MAX_BODY_LENGTH) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!body) {
    return NextResponse.json(
      { error: "invalid_client_metadata", error_description: "Send a small JSON object." },
      { status: 400 }
    );
  }

  const registration = parseClientRegistration(body);
  if ("error" in registration) {
    return NextResponse.json(
      { error: registration.error, error_description: registration.description },
      { status: 400 }
    );
  }

  const client = await registerClient(registration);
  return NextResponse.json(
    {
      client_id: client.id,
      client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    { status: 201, headers: { "Cache-Control": "no-store" } }
  );
}
