import { db } from "@/db";
import { emails, userStats } from "@/db/schema";
import { isReauthRequired } from "@/lib/api/token-error";
import {
  classifyEmailsBatch,
  classifyUntaggedBacklog,
} from "@/lib/services/classify-batch";
import { getUnarchivedEmails } from "@/lib/services/gmail";
import { getValidAccessToken } from "@/lib/services/token";
import { waitUntil } from "@vercel/functions";
import { and, count, eq, gte, inArray, isNull } from "drizzle-orm";

const PAGE_SIZE = 100;
// Gmail can list a message a little after its date, so look back past the last sync.
const SYNC_OVERLAP_MS = 24 * 60 * 60 * 1000;
const NEW_EMAIL_MS = 24 * 60 * 60 * 1000;
const FRESH_MS = 2 * 60 * 1000;
const MAX_WAIT_MS = 20_000;
// Leaves the rest of the route's maxDuration for tagging what was fetched.
const FETCH_BUDGET_MS = 30_000;
// The route's maxDuration: a refresh older than this has been cut off.
const REFRESH_LIFETIME_MS = 60_000;

/** Where a sync should start reading, or undefined for the whole inbox. */
export function syncStart(lastSyncedAt: Date | null | undefined): Date | undefined {
  return lastSyncedAt ? new Date(lastSyncedAt.getTime() - SYNC_OVERLAP_MS) : undefined;
}

/**
 * Store one page of the Gmail inbox, newest first. Emails Sift already has are
 * skipped before their details are fetched. Only rows actually inserted have
 * IDs in the DB, so only those are returned for classification. `after` must stay
 * the same for every page of a sync: a Gmail page token belongs to one query.
 */
export async function syncInboxPage(
  userId: string,
  accessToken: string,
  { after, pageToken }: { after?: Date; pageToken?: string }
): Promise<{ insertedIds: string[]; nextPageToken?: string }> {
  const findKnownIds = async (externalIds: string[]) => {
    const rows = await db
      .select({ externalId: emails.externalId })
      .from(emails)
      .where(and(eq(emails.userId, userId), inArray(emails.externalId, externalIds)));
    return new Set(rows.map((row) => row.externalId));
  };

  const result = await getUnarchivedEmails(
    accessToken,
    PAGE_SIZE,
    pageToken,
    after,
    findKnownIds
  );
  const nextPageToken = result.nextPageToken ?? undefined;
  if (result.emails.length === 0) return { insertedIds: [], nextPageToken };

  const inserted = await db
    .insert(emails)
    .values(
      result.emails.map((email) => ({
        id: crypto.randomUUID(),
        externalId: email.id,
        userId,
        threadId: email.threadId,
        subject: email.subject,
        from: email.from,
        to: email.to,
        snippet: email.snippet,
        date: email.date,
        archivedAt: null,
        deletedAt: null,
        hasUnsubscribe: email.hasUnsubscribe || false,
        unsubscribeUrl: email.unsubscribeUrl || null,
        listId: email.listId,
        isNoreply: email.isNoreply,
        recipientCount: email.recipientCount,
      }))
    )
    .onConflictDoNothing({ target: emails.externalId })
    .returning({ id: emails.id });
  return { insertedIds: inserted.map((row) => row.id), nextPageToken };
}

/** Record that every inbox email up to `syncedAt` is stored, even if none were new. */
export async function markSynced(userId: string, syncedAt: Date): Promise<void> {
  await db
    .insert(userStats)
    .values({ userId, lastSyncedAt: syncedAt })
    .onConflictDoUpdate({ target: userStats.userId, set: { lastSyncedAt: syncedAt } });
}

export async function getLastSyncedAt(userId: string): Promise<Date | null> {
  const rows = await db
    .select({ lastSyncedAt: userStats.lastSyncedAt })
    .from(userStats)
    .where(eq(userStats.userId, userId));
  return rows[0]?.lastSyncedAt ?? null;
}

/** Recently stored inbox emails that classification hasn't reached yet. */
async function countAwaitingTag(userId: string): Promise<number> {
  const rows = await db
    .select({ count: count() })
    .from(emails)
    .where(
      and(
        eq(emails.userId, userId),
        isNull(emails.archivedAt),
        isNull(emails.deletedAt),
        isNull(emails.classificationAttemptedAt),
        gte(emails.createdAt, new Date(Date.now() - NEW_EMAIL_MS))
      )
    );
  return rows[0]?.count ?? 0;
}

type SyncProblem = "google_expired" | "failed" | "incomplete";

function isUnauthorized(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, status } = error as { code?: unknown; status?: unknown };
  return [code, status].some((value) => Number(value) === 401);
}

async function fetchNewEmails(
  userId: string,
  lastSyncedAt: Date | null
): Promise<{ insertedIds: string[]; problem: SyncProblem | null }> {
  const startedAt = new Date();
  const insertedIds: string[] = [];
  const after = syncStart(lastSyncedAt);
  try {
    const accessToken = await getValidAccessToken(userId);
    let pageToken: string | undefined;
    do {
      const page = await syncInboxPage(userId, accessToken, { after, pageToken });
      insertedIds.push(...page.insertedIds);
      pageToken = page.nextPageToken;
    } while (pageToken && Date.now() - startedAt.getTime() < FETCH_BUDGET_MS);

    if (pageToken) return { insertedIds, problem: "incomplete" };
    await markSynced(userId, startedAt);
    return { insertedIds, problem: null };
  } catch (error) {
    console.error("Sync before reading the inbox failed:", error);
    const expired = isReauthRequired(error) || isUnauthorized(error);
    return { insertedIds, problem: expired ? "google_expired" : "failed" };
  }
}

type Refresh = { startedAt: number; fetched: Promise<SyncProblem | null>; tagged: Promise<void> };

// Agents often list tags and threads at the same time; both can share one sync.
const refreshes = new Map<string, Refresh>();

function startRefresh(userId: string, lastSyncedAt: Date | null): Refresh {
  const running = refreshes.get(userId);
  if (running && Date.now() - running.startedAt < REFRESH_LIFETIME_MS) return running;

  const fetching = fetchNewEmails(userId, lastSyncedAt);
  const tagged = fetching
    .then(({ insertedIds }) => classifyEmailsBatch(userId, insertedIds))
    .then(
      () => undefined,
      (error) => console.error("Classification before reading the inbox failed:", error)
    );
  const refresh: Refresh = {
    startedAt: Date.now(),
    fetched: fetching.then(({ problem }) => {
      if (refreshes.get(userId) === refresh) refreshes.delete(userId);
      return problem;
    }),
    tagged,
  };
  refreshes.set(userId, refresh);

  waitUntil(
    tagged
      .then(() => classifyUntaggedBacklog(userId))
      .catch((error) => console.error("Backlog classification failed:", error))
  );
  return refresh;
}

const WARNINGS: Record<SyncProblem, string> = {
  google_expired:
    "Sift's Gmail access has expired, so new mail is missing. The user needs to sign out of Sift and sign in again.",
  failed: "Sift couldn't check Gmail for new mail, so some may be missing.",
  incomplete:
    "Sift is still fetching mail from Gmail, so some is missing. List again in a moment to see the rest.",
};

function describeProblem(problem: SyncProblem, lastSyncedAt: Date | null): string {
  return problem === "incomplete" && !lastSyncedAt
    ? `${WARNINGS.incomplete} If this keeps happening, the user can open Sift in a browser to finish the first sync.`
    : WARNINGS[problem];
}

export type InboxFreshness = {
  lastSyncedAt: string | null;
  emailsAwaitingTag: number;
  syncWarning?: string;
};

/**
 * Bring stored mail up to date with Gmail before it's read, unless that
 * happened moments ago. Waits a limited time for new emails to be fetched and
 * tagged; the rest finishes after the response. A failed sync never fails the
 * read: the caller gets stored mail and a warning.
 */
export async function refreshInbox(userId: string): Promise<InboxFreshness> {
  const lastSyncedAt = await getLastSyncedAt(userId);
  if (lastSyncedAt && Date.now() - lastSyncedAt.getTime() < FRESH_MS) {
    return describeFreshness(userId, null);
  }

  const { fetched, tagged } = startRefresh(userId, lastSyncedAt);
  let problem: SyncProblem | null = "incomplete";
  const finished = fetched.then((result) => {
    problem = result;
    return tagged;
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, MAX_WAIT_MS);
  });
  await Promise.race([finished, timeout]);
  clearTimeout(timer);

  return describeFreshness(userId, problem);
}

/** How current stored mail is, without contacting Gmail. */
export async function describeFreshness(
  userId: string,
  problem: SyncProblem | null = null
): Promise<InboxFreshness> {
  const [lastSyncedAt, emailsAwaitingTag] = await Promise.all([
    getLastSyncedAt(userId),
    countAwaitingTag(userId),
  ]);
  return {
    lastSyncedAt: lastSyncedAt?.toISOString() ?? null,
    emailsAwaitingTag,
    ...(problem ? { syncWarning: describeProblem(problem, lastSyncedAt) } : {}),
  };
}
