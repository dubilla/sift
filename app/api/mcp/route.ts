import { NextResponse } from "next/server";
import { withAuth, type AuthedUser } from "@/lib/api/with-auth";
import { JSON_RPC_ERRORS, jsonRpcError } from "@/lib/mcp/jsonrpc";
import { requestOrigin } from "@/lib/mobile-auth";
import { mcpChallenge } from "@/lib/oauth/protocol";
import { getOAuthUser } from "@/lib/oauth/store";
import { handleMcpMessage, SUPPORTED_PROTOCOL_VERSIONS } from "@/lib/mcp/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function badRequest(code: number, message: string) {
  return NextResponse.json(jsonRpcError(null, code, message), { status: 400 });
}

async function handleRequest(request: Request, user: AuthedUser): Promise<Response> {
  const version = request.headers.get("mcp-protocol-version");
  if (version && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    return badRequest(JSON_RPC_ERRORS.invalidRequest, `Unsupported MCP protocol version: ${version}`);
  }

  let message: unknown;
  try {
    message = await request.json();
  } catch {
    return badRequest(JSON_RPC_ERRORS.parse, "Request body is not valid JSON.");
  }
  if (Array.isArray(message)) {
    return badRequest(
      JSON_RPC_ERRORS.invalidRequest,
      "Batches aren't supported; send one message per request."
    );
  }

  const response = await handleMcpMessage(message, user.id);
  if (response === null) return new NextResponse(null, { status: 202 });
  return NextResponse.json(response, { status: response.id === null ? 400 : 200 });
}

const handleSessionRequest = withAuth(handleRequest);

/**
 * MCP server (streamable HTTP). Stateless: every POST carries one JSON-RPC
 * message and gets one JSON response, with no session or SSE stream. Accepts an
 * OAuth access token, which works only here, or anything `withAuth` accepts.
 */
export async function POST(request: Request) {
  const oauthUser = await getOAuthUser(request);
  const response = oauthUser
    ? await handleRequest(request, oauthUser)
    : await handleSessionRequest(request);
  if (response.status !== 401) return response;
  // MCP clients parse the body as JSON-RPC, so withAuth's plain one won't do.
  return NextResponse.json(
    jsonRpcError(
      null,
      JSON_RPC_ERRORS.unauthorized,
      "Missing, expired or revoked Sift token. Sign in to Sift again from this app. If you pasted a token, run `npm run sift -- login` and reconnect with the new one."
    ),
    { status: 401, headers: { "WWW-Authenticate": mcpChallenge(requestOrigin(request)) } }
  );
}

// The transport has servers without an SSE stream or sessions answer 405.
function methodNotAllowed() {
  return NextResponse.json(
    jsonRpcError(null, JSON_RPC_ERRORS.invalidRequest, "This MCP server only accepts POST."),
    { status: 405, headers: { Allow: "POST" } }
  );
}

export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;
