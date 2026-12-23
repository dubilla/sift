import { createHash, randomBytes } from "crypto";
import { and, desc, eq, gt, isNull, lt, notExists } from "drizzle-orm";
import { db } from "@/db";
import { oauthClients, oauthCodes, oauthConnections, oauthTokens } from "@/db/schema";
import {
  isSameRedirectUri,
  verifyPkce,
  type AuthorizationClient,
  type AuthorizationRequest,
  type ClientRegistration,
} from "./protocol";

const ACCESS_TOKEN_PREFIX = "sift_mcp_";
const REFRESH_TOKEN_PREFIX = "sift_refresh_";
const DAY_MS = 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const REFRESH_TOKEN_TTL_MS = 90 * DAY_MS;
// A client that loses a response, or refreshes twice at once, may retry the same token.
const REFRESH_RETRY_MS = 60 * 1000;
const UNUSED_CLIENT_TTL_MS = 180 * DAY_MS;

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface Connection {
  id: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

export async function registerClient({ name, redirectUris }: ClientRegistration) {
  await db.delete(oauthClients).where(
    and(
      lt(oauthClients.createdAt, new Date(Date.now() - UNUSED_CLIENT_TTL_MS)),
      notExists(
        db
          .select({ id: oauthConnections.id })
          .from(oauthConnections)
          .where(eq(oauthConnections.clientId, oauthClients.id))
      )
    )
  );
  const [client] = await db.insert(oauthClients).values({ name, redirectUris }).returning();
  return client;
}

export async function findClient(id: string): Promise<AuthorizationClient | null> {
  const [client] = await db.select().from(oauthClients).where(eq(oauthClients.id, id)).limit(1);
  return client ?? null;
}

export async function createCode(userId: string, request: AuthorizationRequest): Promise<string> {
  const code = randomToken();
  await db.insert(oauthCodes).values({
    userId,
    clientId: request.client.id,
    codeHash: sha256(code),
    codeChallenge: request.codeChallenge,
    redirectUri: request.redirectUri,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });
  return code;
}

async function issueTokens(tx: Transaction, connectionId: string): Promise<TokenPair> {
  const accessToken = `${ACCESS_TOKEN_PREFIX}${randomToken()}`;
  const refreshToken = `${REFRESH_TOKEN_PREFIX}${randomToken()}`;
  const now = Date.now();
  await tx.insert(oauthTokens).values({
    connectionId,
    accessTokenHash: sha256(accessToken),
    accessExpiresAt: new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000),
    refreshTokenHash: sha256(refreshToken),
    refreshExpiresAt: new Date(now + REFRESH_TOKEN_TTL_MS),
  });
  return { accessToken, refreshToken };
}

async function revoke(tx: Transaction, connectionId: string): Promise<void> {
  await tx
    .update(oauthConnections)
    .set({ revokedAt: new Date() })
    .where(and(eq(oauthConnections.id, connectionId), isNull(oauthConnections.revokedAt)));
}

/** Null when the code is unknown, expired, used, or doesn't belong to this request. */
export async function exchangeCode(input: {
  code: string;
  clientId: string;
  redirectUri: string | null;
  codeVerifier: string;
}): Promise<TokenPair | null> {
  return db.transaction(async (tx) => {
    const [code] = await tx
      .select()
      .from(oauthCodes)
      .where(
        and(eq(oauthCodes.codeHash, sha256(input.code)), eq(oauthCodes.clientId, input.clientId))
      )
      .for("update");
    if (!code) return null;
    if (code.usedAt) {
      if (code.connectionId) await revoke(tx, code.connectionId);
      return null;
    }

    // A failed attempt uses the code up too, so a stolen one can't be retried.
    const valid =
      code.expiresAt > new Date() &&
      (input.redirectUri === null || isSameRedirectUri(code.redirectUri, input.redirectUri)) &&
      verifyPkce(input.codeVerifier, code.codeChallenge);
    if (!valid) {
      await tx.update(oauthCodes).set({ usedAt: new Date() }).where(eq(oauthCodes.id, code.id));
      return null;
    }

    // Reconnecting replaces the app's earlier access instead of leaving it active.
    await tx
      .update(oauthConnections)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(oauthConnections.userId, code.userId),
          eq(oauthConnections.clientId, code.clientId),
          isNull(oauthConnections.revokedAt)
        )
      );
    const [connection] = await tx
      .insert(oauthConnections)
      .values({ userId: code.userId, clientId: code.clientId })
      .returning({ id: oauthConnections.id });
    await tx
      .update(oauthCodes)
      .set({ usedAt: new Date(), connectionId: connection.id })
      .where(eq(oauthCodes.id, code.id));
    return issueTokens(tx, connection.id);
  });
}

/** Null when the token is unknown, expired, revoked, or was already used. */
export async function refreshTokens(input: {
  refreshToken: string;
  clientId: string;
}): Promise<TokenPair | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ token: oauthTokens, connection: oauthConnections })
      .from(oauthTokens)
      .innerJoin(oauthConnections, eq(oauthTokens.connectionId, oauthConnections.id))
      .where(
        and(
          eq(oauthTokens.refreshTokenHash, sha256(input.refreshToken)),
          eq(oauthConnections.clientId, input.clientId)
        )
      )
      .for("update");
    const now = new Date();
    if (!row || row.connection.revokedAt || row.token.refreshExpiresAt <= now) return null;

    const { refreshUsedAt } = row.token;
    if (refreshUsedAt && now.getTime() - refreshUsedAt.getTime() > REFRESH_RETRY_MS) {
      // Two holders of one token means it leaked, and Sift can't tell which is the thief.
      await revoke(tx, row.connection.id);
      return null;
    }
    if (!refreshUsedAt) {
      await tx
        .update(oauthTokens)
        .set({ refreshUsedAt: now })
        .where(eq(oauthTokens.id, row.token.id));
    }
    await tx
      .delete(oauthTokens)
      .where(
        and(eq(oauthTokens.connectionId, row.connection.id), lt(oauthTokens.refreshExpiresAt, now))
      );
    return issueTokens(tx, row.connection.id);
  });
}

/** Resolves an OAuth access token. Only the MCP route may call this. */
export async function getOAuthUser(request: Request): Promise<{ id: string } | null> {
  const token = /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token?.startsWith(ACCESS_TOKEN_PREFIX)) return null;

  const [row] = await db
    .select({ connectionId: oauthConnections.id, userId: oauthConnections.userId })
    .from(oauthTokens)
    .innerJoin(oauthConnections, eq(oauthTokens.connectionId, oauthConnections.id))
    .where(
      and(
        eq(oauthTokens.accessTokenHash, sha256(token)),
        gt(oauthTokens.accessExpiresAt, new Date()),
        isNull(oauthConnections.revokedAt)
      )
    )
    .limit(1);
  if (!row) return null;

  await db
    .update(oauthConnections)
    .set({ lastUsedAt: new Date() })
    .where(eq(oauthConnections.id, row.connectionId));
  return { id: row.userId };
}

/** Connections that still work: not revoked, with a refresh token that hasn't expired. */
export async function listConnections(userId: string): Promise<Connection[]> {
  return db
    .selectDistinct({
      id: oauthConnections.id,
      name: oauthClients.name,
      createdAt: oauthConnections.createdAt,
      lastUsedAt: oauthConnections.lastUsedAt,
    })
    .from(oauthConnections)
    .innerJoin(oauthClients, eq(oauthConnections.clientId, oauthClients.id))
    .innerJoin(oauthTokens, eq(oauthTokens.connectionId, oauthConnections.id))
    .where(
      and(
        eq(oauthConnections.userId, userId),
        isNull(oauthConnections.revokedAt),
        gt(oauthTokens.refreshExpiresAt, new Date())
      )
    )
    .orderBy(desc(oauthConnections.createdAt));
}

export async function revokeConnection(userId: string, id: string): Promise<boolean> {
  const revoked = await db
    .update(oauthConnections)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(oauthConnections.id, id),
        eq(oauthConnections.userId, userId),
        isNull(oauthConnections.revokedAt)
      )
    )
    .returning({ id: oauthConnections.id });
  return revoked.length > 0;
}
