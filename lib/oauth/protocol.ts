import { createHash } from "crypto";

export const MCP_SCOPE = "inbox";
export const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 2000;
const MAX_CLIENT_NAME_LENGTH = 80;
const MAX_STATE_LENGTH = 4000;

export function mcpResourceUrl(origin: string): string {
  return `${origin}/api/mcp`;
}

export function mcpChallenge(origin: string): string {
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", scope="${MCP_SCOPE}"`;
}

export function protectedResourceMetadata(origin: string) {
  return {
    resource: mcpResourceUrl(origin),
    resource_name: "Sift",
    authorization_servers: [origin],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ["header"],
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorizations/new`,
    token_endpoint: `${origin}/api/oauth/tokens`,
    registration_endpoint: `${origin}/api/oauth/clients`,
    scopes_supported: [MCP_SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  };
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function isLoopbackUrl(url: URL): boolean {
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** HTTPS anywhere, or plain HTTP to the user's own machine. */
export function isAllowedRedirectUri(value: string): boolean {
  const url = value.length <= MAX_REDIRECT_URI_LENGTH ? parseUrl(value) : null;
  if (!url || url.username || url.password || value.includes("#")) return false;
  return url.protocol === "https:" || isLoopbackUrl(url);
}

function sameLoopbackEndpoint(a: string, b: string, { ignorePort }: { ignorePort: boolean }) {
  const left = parseUrl(a);
  const right = parseUrl(b);
  return Boolean(
    left &&
      right &&
      isLoopbackUrl(left) &&
      isLoopbackUrl(right) &&
      !right.username &&
      !right.password &&
      !b.includes("#") &&
      left.pathname === right.pathname &&
      left.search === right.search &&
      (ignorePort || left.port === right.port)
  );
}

/**
 * Next rewrites the first loopback address in a request's URL to `localhost`, query
 * string included, so loopback hosts are interchangeable when comparing URIs.
 */
export function isSameRedirectUri(a: string, b: string): boolean {
  return a === b || sameLoopbackEndpoint(a, b, { ignorePort: false });
}

/**
 * The URI to redirect to, or null if the client didn't register it. Native apps
 * listen on a port chosen at sign-in, so loopback ports are ignored (RFC 8252 7.3)
 * and the registered host is kept.
 */
export function resolveRedirectUri(registered: string[], requested: string): string | null {
  if (registered.includes(requested)) return requested;
  const match = registered.find((uri) => sameLoopbackEndpoint(uri, requested, { ignorePort: true }));
  if (!match) return null;
  const resolved = new URL(match);
  resolved.port = new URL(requested).port;
  return resolved.toString();
}

export function isMcpResource(value: string, origin: string): boolean {
  const expected = mcpResourceUrl(origin);
  const actual = value.replace(/\/$/, "");
  return actual === expected || sameLoopbackEndpoint(expected, actual, { ignorePort: false });
}

export interface ClientRegistration {
  name: string;
  redirectUris: string[];
}

export function parseClientRegistration(
  body: unknown
): ClientRegistration | { error: string; description: string } {
  const { client_name: rawName, redirect_uris: redirectUris } =
    body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.length > MAX_REDIRECT_URIS ||
    !redirectUris.every((uri) => typeof uri === "string" && isAllowedRedirectUri(uri))
  ) {
    return {
      error: "invalid_redirect_uri",
      description: `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} HTTPS or loopback HTTP URLs without fragments.`,
    };
  }
  // The name is shown on the approval page, so drop invisible and direction-changing characters.
  const name =
    typeof rawName === "string"
      ? rawName.replace(new RegExp("[\\p{C}\\p{Zl}\\p{Zp}]", "gu"), "").trim().slice(0, MAX_CLIENT_NAME_LENGTH)
      : "";
  return { name: name || "Unnamed app", redirectUris };
}

export interface AuthorizationClient {
  id: string;
  name: string;
  redirectUris: string[];
}

export interface AuthorizationRequest {
  client: AuthorizationClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
}

export const AUTHORIZATION_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "resource",
  "scope",
] as const;

export type AuthorizationParams = Partial<Record<(typeof AUTHORIZATION_PARAMS)[number], string>>;

/** Keeps known parameters; one sent twice arrives as an array and counts as missing. */
export function pickAuthorizationParams(input: unknown): AuthorizationParams {
  const source = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const params: AuthorizationParams = {};
  for (const key of AUTHORIZATION_PARAMS) {
    const value = source[key];
    if (typeof value === "string") params[key] = value;
  }
  return params;
}

/**
 * Problems are returned to show on Sift's own page. Anyone can register a client, so
 * redirecting before the user has chosen would make Sift an open redirector.
 */
export async function validateAuthorizationRequest(
  params: AuthorizationParams,
  origin: string,
  findClient: (id: string) => Promise<AuthorizationClient | null>
): Promise<AuthorizationRequest | { problem: string }> {
  const client = params.client_id ? await findClient(params.client_id) : null;
  if (!client) {
    return { problem: "Sift doesn't recognize this app. Remove Sift from the app, then add it again." };
  }
  const redirectUri = params.redirect_uri
    ? resolveRedirectUri(client.redirectUris, params.redirect_uri)
    : null;
  if (!redirectUri) {
    return { problem: "This app asked to return to an address it didn't register with Sift." };
  }
  if (params.response_type !== "code") {
    return { problem: "This app asked for a type of sign-in Sift doesn't support." };
  }
  if (
    params.code_challenge_method !== "S256" ||
    !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge ?? "")
  ) {
    return { problem: "This app didn't include the security check (PKCE) Sift requires." };
  }
  if (params.resource !== undefined && !isMcpResource(params.resource, origin)) {
    return { problem: "This app asked for access to something other than Sift's MCP server." };
  }
  if ((params.state ?? "").length > MAX_STATE_LENGTH) {
    return { problem: "This app sent a sign-in request that's too long." };
  }
  return {
    client,
    redirectUri,
    codeChallenge: params.code_challenge!,
    state: params.state ?? null,
  };
}

export function authorizationResponseUrl(
  request: Pick<AuthorizationRequest, "redirectUri" | "state">,
  origin: string,
  result: { code: string } | { error: string }
): string {
  const url = new URL(request.redirectUri);
  for (const [key, value] of Object.entries(result)) url.searchParams.set(key, value);
  if (request.state !== null) url.searchParams.set("state", request.state);
  url.searchParams.set("iss", origin);
  return url.toString();
}

export function verifyPkce(verifier: string, challenge: string): boolean {
  return (
    /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) &&
    createHash("sha256").update(verifier).digest("base64url") === challenge
  );
}

