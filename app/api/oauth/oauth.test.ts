// @vitest-environment node
import { createHash } from "crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => {
  const { createPgliteDb } = await import("@/lib/test-utils/pglite-db");
  return { db: await createPgliteDb() };
});
vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import { db } from "@/db";
import { oauthClients, oauthCodes, oauthTokens, users } from "@/db/schema";
import { GET as getServerMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as getResourceMetadata } from "@/app/.well-known/oauth-protected-resource/[[...path]]/route";
import { POST as mcp } from "@/app/api/mcp/route";
import { GET as health } from "@/app/api/diagnostics/health/route";
import { POST as authorize } from "./authorizations/route";
import { POST as register } from "./clients/route";
import { DELETE as disconnect } from "./connections/[id]/route";
import { GET as connections } from "./connections/route";
import { POST as token } from "./tokens/route";

const ORIGIN = "https://sift.example.com";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(64);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const HOUR = 60 * 60 * 1000;

let userId: string;
let now: number;

function signIn(id: string | null) {
  vi.mocked(auth as any).mockResolvedValue(id ? { user: { id } } : null);
}

async function createUser() {
  const [user] = await db
    .insert(users)
    .values({ email: `${crypto.randomUUID()}@example.com` })
    .returning();
  return user.id;
}

function request(path: string, init: RequestInit = {}) {
  return new Request(`${ORIGIN}${path}`, {
    ...init,
    headers: { host: "sift.example.com", origin: ORIGIN, ...init.headers },
  });
}

async function registerClient(redirectUris = [REDIRECT_URI]) {
  const response = await register(
    request("/api/oauth/clients", {
      method: "POST",
      body: JSON.stringify({ client_name: "Claude", redirect_uris: redirectUris }),
    })
  );
  expect(response.status).toBe(201);
  return (await response.json()).client_id as string;
}

function choose(
  clientId: string,
  approved: boolean,
  headers: Record<string, string> = {},
  redirectUri = REDIRECT_URI
) {
  return authorize(
    request("/api/oauth/authorizations", {
      method: "POST",
      headers,
      body: JSON.stringify({
        approved,
        params: {
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: CHALLENGE,
          code_challenge_method: "S256",
          state: "state",
          resource: `${ORIGIN}/api/mcp`,
        },
      }),
    })
  );
}

async function approve(clientId: string) {
  const { redirectTo } = await (await choose(clientId, true)).json();
  return new URL(redirectTo).searchParams.get("code")!;
}

async function postToken(fields: Record<string, string>) {
  const response = await token(
    request("/api/oauth/tokens", { method: "POST", body: new URLSearchParams(fields) })
  );
  return { status: response.status, body: await response.json() };
}

function exchange(clientId: string, code: string, overrides: Record<string, string> = {}) {
  return postToken({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: VERIFIER,
    ...overrides,
  });
}

function refresh(clientId: string, refreshToken: string) {
  return postToken({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken });
}

async function mcpStatus(accessToken: string) {
  signIn(null);
  const response = await mcp(
    request("/api/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
  );
  signIn(userId);
  return response.status;
}

async function connect() {
  const clientId = await registerClient();
  const { status, body } = await exchange(clientId, await approve(clientId));
  expect(status).toBe(200);
  return { clientId, accessToken: body.access_token, refreshToken: body.refresh_token };
}

beforeEach(async () => {
  now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now });
  userId = await createUser();
  signIn(userId);
});

afterEach(() => {
  vi.useRealTimers();
});

function advance(ms: number) {
  now += ms;
  vi.setSystemTime(now);
}

describe("discovery", () => {
  it("leads from a 401 to the sign-in endpoints", async () => {
    signIn(null);
    const response = await mcp(request("/api/mcp", { method: "POST", body: "{}" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp", scope="inbox"`
    );

    const resource = await getResourceMetadata(request("/"), { params: { path: ["api", "mcp"] } });
    expect(await resource.json()).toMatchObject({
      resource: `${ORIGIN}/api/mcp`,
      authorization_servers: [ORIGIN],
    });

    expect(await (await getServerMetadata(request("/"))).json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorizations/new`,
      registration_endpoint: `${ORIGIN}/api/oauth/clients`,
      token_endpoint: `${ORIGIN}/api/oauth/tokens`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
  });
});

describe("registration", () => {
  it("drops clients nobody connected within 180 days, and keeps connected ones", async () => {
    const unused = await registerClient();
    const { clientId } = await connect();
    await db
      .update(oauthClients)
      .set({ createdAt: new Date(now - 181 * 24 * HOUR) });
    await registerClient();

    const ids = (await db.select().from(oauthClients)).map(({ id }) => id);
    expect(ids).toContain(clientId);
    expect(ids).not.toContain(unused);
  });
});

describe("approval", () => {
  it("returns a code, the state and the issuer", async () => {
    const { redirectTo } = await (await choose(await registerClient(), true)).json();
    const url = new URL(redirectTo);
    expect(url.origin + url.pathname).toBe(REDIRECT_URI);
    expect(url.searchParams.get("code")).toBeTruthy();
    expect(url.searchParams.get("state")).toBe("state");
    expect(url.searchParams.get("iss")).toBe(ORIGIN);
  });

  it("returns access_denied when the user cancels", async () => {
    const { redirectTo } = await (await choose(await registerClient(), false)).json();
    expect(new URL(redirectTo).searchParams.get("error")).toBe("access_denied");
    expect(new URL(redirectTo).searchParams.has("code")).toBe(false);
  });

  it("refuses signed-out users and other sites", async () => {
    const clientId = await registerClient();
    expect((await choose(clientId, true, { origin: "https://evil.com" })).status).toBe(403);
    expect((await choose(clientId, true, { origin: "" })).status).toBe(403);
    signIn(null);
    expect((await choose(clientId, true)).status).toBe(401);
  });
});

describe("codes", () => {
  it("connects the app to the MCP server and nothing else", async () => {
    const { accessToken } = await connect();
    expect(await mcpStatus(accessToken)).toBe(200);

    signIn(null);
    const response = await health(
      request("/api/diagnostics/health", { headers: { authorization: `Bearer ${accessToken}` } })
    );
    expect(response.status).toBe(401);
  });

  it("stores only hashes", async () => {
    const { accessToken, refreshToken } = await connect();
    const stored = JSON.stringify([
      await db.select().from(oauthTokens),
      await db.select().from(oauthCodes),
    ]);
    expect(stored).not.toContain(accessToken);
    expect(stored).not.toContain(refreshToken);
  });

  it("revokes the connection when a code is replayed", async () => {
    const clientId = await registerClient();
    const code = await approve(clientId);
    const { body } = await exchange(clientId, code);
    expect(await exchange(clientId, code)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(await mcpStatus(body.access_token)).toBe(401);
  });

  it.each([
    ["verifier", { code_verifier: "w".repeat(64) }],
    ["redirect", { redirect_uri: "https://claude.ai/other" }],
  ])("uses the code up when the %s is wrong", async (_name, overrides) => {
    const clientId = await registerClient();
    const code = await approve(clientId);
    expect((await exchange(clientId, code, overrides)).body.error).toBe("invalid_grant");
    expect((await exchange(clientId, code)).body.error).toBe("invalid_grant");
  });

  it("accepts a request without a redirect, as OAuth 2.1 sends it", async () => {
    const clientId = await registerClient();
    const { status } = await postToken({
      grant_type: "authorization_code",
      client_id: clientId,
      code: await approve(clientId),
      code_verifier: VERIFIER,
    });
    expect(status).toBe(200);
  });

  it("signs in a native app whose loopback address Next rewrote", async () => {
    const clientId = await registerClient(["http://127.0.0.1/callback"]);
    const rewritten = new NextRequest(
      `${ORIGIN}/oauth/authorizations/new?redirect_uri=http://127.0.0.1:53682/callback`
    ).nextUrl.searchParams.get("redirect_uri")!;
    expect(rewritten).toBe("http://localhost:53682/callback");

    const { redirectTo } = await (await choose(clientId, true, {}, rewritten)).json();
    const url = new URL(redirectTo);
    expect(url.origin).toBe("http://127.0.0.1:53682");
    const { status } = await exchange(clientId, url.searchParams.get("code")!, {
      redirect_uri: "http://127.0.0.1:53682/callback",
    });
    expect(status).toBe(200);
  });

  it("refuses tokens for another resource", async () => {
    const clientId = await registerClient();
    const { body } = await exchange(clientId, await approve(clientId), {
      resource: "https://other.example.com/mcp",
    });
    expect(body.error).toBe("invalid_target");
  });

  it("replaces the earlier connection when the same app reconnects", async () => {
    const { clientId, accessToken } = await connect();
    const { body } = await exchange(clientId, await approve(clientId));
    expect(await mcpStatus(accessToken)).toBe(401);
    expect(await mcpStatus(body.access_token)).toBe(200);
  });

  it("rejects another client's code, and an expired one", async () => {
    const clientId = await registerClient();
    const code = await approve(clientId);
    expect((await exchange(await registerClient(), code)).body.error).toBe("invalid_grant");
    advance(6 * 60 * 1000);
    expect((await exchange(clientId, code)).body.error).toBe("invalid_grant");
  });
});

describe("refresh", () => {
  it("replaces an expired access token", async () => {
    const { clientId, accessToken, refreshToken } = await connect();
    advance(HOUR + 1000);
    expect(await mcpStatus(accessToken)).toBe(401);

    const { status, body } = await refresh(clientId, refreshToken);
    expect(status).toBe(200);
    expect(body.refresh_token).not.toBe(refreshToken);
    expect(await mcpStatus(body.access_token)).toBe(200);
  });

  it("allows an immediate retry, then treats reuse as a leak", async () => {
    const { clientId, refreshToken } = await connect();
    const first = await refresh(clientId, refreshToken);
    advance(10 * 1000);
    expect((await refresh(clientId, refreshToken)).status).toBe(200);
    expect(await mcpStatus(first.body.access_token)).toBe(200);

    advance(2 * 60 * 1000);
    expect((await refresh(clientId, refreshToken)).body.error).toBe("invalid_grant");
    expect(await mcpStatus(first.body.access_token)).toBe(401);
    expect((await refresh(clientId, first.body.refresh_token)).body.error).toBe("invalid_grant");
  });

  it("rejects another client, and a connection unused for 90 days", async () => {
    const { clientId, refreshToken } = await connect();
    expect((await refresh(await registerClient(), refreshToken)).body.error).toBe("invalid_grant");
    advance(91 * 24 * HOUR);
    expect((await refresh(clientId, refreshToken)).body.error).toBe("invalid_grant");
  });
});

describe("connected apps", () => {
  const list = async () => (await (await connections(request("/"))).json()).connections;
  const remove = (id: string) =>
    disconnect(request("/", { method: "DELETE" }), { params: { id } });

  it("lists a connection once and cuts it off on disconnect", async () => {
    const { clientId, accessToken, refreshToken } = await connect();
    const { body } = await refresh(clientId, refreshToken);
    await mcpStatus(accessToken);

    const listed = await list();
    expect(listed).toEqual([expect.objectContaining({ name: "Claude", lastUsedAt: expect.any(String) })]);

    expect((await remove(listed[0].id)).status).toBe(200);
    expect(await list()).toEqual([]);
    expect(await mcpStatus(body.access_token)).toBe(401);
    expect((await refresh(clientId, body.refresh_token)).body.error).toBe("invalid_grant");
  });

  it("hides and protects other users' connections", async () => {
    const { accessToken } = await connect();
    const [{ id }] = await list();
    signIn(await createUser());
    expect(await list()).toEqual([]);
    expect((await remove(id)).status).toBe(404);
    expect(await mcpStatus(accessToken)).toBe(200);
  });
});
