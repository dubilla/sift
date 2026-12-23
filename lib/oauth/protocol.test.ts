import { describe, expect, it, vi } from "vitest";
import {
  authorizationResponseUrl,
  isAllowedRedirectUri,
  parseClientRegistration,
  pickAuthorizationParams,
  resolveRedirectUri,
  validateAuthorizationRequest,
} from "./protocol";

const ORIGIN = "https://sift.example.com";
const client = { id: "client", name: "Claude", redirectUris: ["https://claude.ai/callback"] };
const params = {
  response_type: "code",
  client_id: "client",
  redirect_uri: "https://claude.ai/callback",
  code_challenge: "a".repeat(43),
  code_challenge_method: "S256",
  state: "xyz",
  resource: `${ORIGIN}/api/mcp`,
};

describe("redirect URIs", () => {
  it.each([
    "https://claude.ai/api/mcp/auth_callback",
    "http://localhost:3118/callback",
    "http://127.0.0.1/callback",
  ])("allows %s", (uri) => expect(isAllowedRedirectUri(uri)).toBe(true));

  it.each([
    "http://evil.com/callback",
    "http://localhost.evil.com/callback",
    "http://localhost@evil.com/callback",
    "https://user:pass@evil.com/callback",
    "https://claude.ai/callback#fragment",
    "javascript:alert(1)",
    "data:text/html,hi",
    "not a url",
  ])("rejects %s", (uri) => expect(isAllowedRedirectUri(uri)).toBe(false));

  it("ignores the port for loopback, and restores the host Next rewrites", () => {
    expect(
      resolveRedirectUri(["http://127.0.0.1/callback"], "http://localhost:53682/callback")
    ).toBe("http://127.0.0.1:53682/callback");
  });

  it.each([
    ["http://127.0.0.1/callback", "http://127.0.0.1:53682/other"],
    ["http://127.0.0.1/callback", "http://user@127.0.0.1:53682/callback"],
    ["https://claude.ai/callback", "https://claude.ai:8443/callback"],
    ["https://claude.ai/callback", "https://claude.ai/callback?next=evil"],
  ])("with %s registered, rejects %s", (registered, requested) =>
    expect(resolveRedirectUri([registered], requested)).toBeNull()
  );
});

describe("client registration", () => {
  it("strips characters that could disguise the name", () => {
    expect(
      parseClientRegistration({
        client_name: " Cla\u202Eude\u200B\n ",
        redirect_uris: ["https://claude.ai/callback"],
      })
    ).toEqual({ name: "Claude", redirectUris: ["https://claude.ai/callback"] });
  });

  it.each([null, {}, { redirect_uris: [] }, { redirect_uris: ["https://a.com", "javascript:alert(1)"] }])(
    "rejects %j",
    (body) => expect(parseClientRegistration(body)).toMatchObject({ error: "invalid_redirect_uri" })
  );
});

describe("authorization requests", () => {
  const validate = (overrides: Record<string, unknown> = {}, found: typeof client | null = client) =>
    validateAuthorizationRequest(
      pickAuthorizationParams({ ...params, ...overrides }),
      ORIGIN,
      vi.fn(async () => found)
    );

  it("accepts a valid request, with or without a resource", async () => {
    const expected = { client, redirectUri: params.redirect_uri, codeChallenge: params.code_challenge, state: "xyz" };
    expect(await validate()).toEqual(expected);
    expect(await validate({ resource: undefined })).toEqual(expected);
  });

  it.each([
    ["an unregistered redirect", { redirect_uri: "https://evil.com/callback" }],
    ["a repeated redirect", { redirect_uri: [params.redirect_uri, "https://evil.com"] }],
    ["the implicit flow", { response_type: "token" }],
    ["no PKCE", { code_challenge: undefined }],
    ["plain PKCE", { code_challenge_method: "plain" }],
    ["another resource", { resource: "https://other.example.com/api/mcp" }],
  ])("rejects %s", async (_name, overrides) =>
    expect(await validate(overrides)).toEqual({ problem: expect.any(String) })
  );

  it("rejects an unknown client", async () =>
    expect(await validate({}, null)).toEqual({ problem: expect.any(String) }));

  it("returns the state and issuer, and keeps the redirect's own query", () => {
    expect(
      authorizationResponseUrl({ redirectUri: "https://a.com/cb?x=1", state: "s&t" }, ORIGIN, { code: "abc" })
    ).toBe("https://a.com/cb?x=1&code=abc&state=s%26t&iss=https%3A%2F%2Fsift.example.com");
  });
});
