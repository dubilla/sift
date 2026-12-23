import { NextResponse } from "next/server";
import { requestOrigin } from "@/lib/mobile-auth";
import { isMcpResource, MCP_SCOPE } from "@/lib/oauth/protocol";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  exchangeCode,
  refreshTokens,
  type TokenPair,
} from "@/lib/oauth/store";

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

function oauthError(error: string, description: string) {
  return NextResponse.json(
    { error, error_description: description },
    { status: 400, headers: NO_STORE }
  );
}

function tokenResponse(tokens: TokenPair) {
  return NextResponse.json(
    {
      access_token: tokens.accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: tokens.refreshToken,
      scope: MCP_SCOPE,
    },
    { headers: NO_STORE }
  );
}

/** OAuth token endpoint: trades an approval code, or a refresh token, for new tokens. */
export async function POST(request: Request) {
  const form = new URLSearchParams(await request.text());
  const clientId = form.get("client_id");
  if (!clientId) return oauthError("invalid_request", "client_id is required.");
  const resource = form.get("resource");
  if (resource && !isMcpResource(resource, requestOrigin(request))) {
    return oauthError("invalid_target", "Sift only issues tokens for its MCP server.");
  }

  switch (form.get("grant_type")) {
    case "authorization_code": {
      const code = form.get("code");
      // OAuth 2.1 drops redirect_uri here, so check it only when a client sends it.
      const redirectUri = form.get("redirect_uri");
      const codeVerifier = form.get("code_verifier");
      if (!code || !codeVerifier) {
        return oauthError("invalid_request", "code and code_verifier are required.");
      }
      const tokens = await exchangeCode({ code, clientId, redirectUri, codeVerifier });
      return tokens
        ? tokenResponse(tokens)
        : oauthError("invalid_grant", "The code is invalid, expired or already used.");
    }
    case "refresh_token": {
      const refreshToken = form.get("refresh_token");
      if (!refreshToken) return oauthError("invalid_request", "refresh_token is required.");
      const tokens = await refreshTokens({ refreshToken, clientId });
      return tokens
        ? tokenResponse(tokens)
        : oauthError("invalid_grant", "The refresh token is invalid, expired or revoked.");
    }
    default:
      return oauthError(
        "unsupported_grant_type",
        "grant_type must be authorization_code or refresh_token."
      );
  }
}
