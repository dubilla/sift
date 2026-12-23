// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

vi.mock("@/lib/mobile-auth", () => ({
  getCurrentSession: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
  },
}));

import { POST } from "./route";
import { getCurrentSession } from "@/lib/mobile-auth";
import { db } from "@/db";
import { classificationCorrections, emails, emailTags, tags } from "@/db/schema";

const dialect = new PgDialect();

// The real classifier runs against this, so a write anywhere in the pipeline is caught.
function mockDb(fixtures: Map<unknown, unknown[]>) {
  const queries: { table: unknown; sql: string; params: unknown[] }[] = [];
  vi.mocked(db.select).mockImplementation((() => {
    const query: { table: unknown; sql: string; params: unknown[] } = {
      table: undefined,
      sql: "",
      params: [],
    };
    const chain: any = {
      from: (table: unknown) => {
        query.table = table;
        queries.push(query);
        return chain;
      },
      innerJoin: () => chain,
      where: (cond: SQL) => {
        Object.assign(query, dialect.sqlToQuery(cond));
        return chain;
      },
      orderBy: () => chain,
      limit: () => chain,
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(fixtures.get(query.table) ?? []).then(resolve, reject),
    };
    return chain;
  }) as any);
  return queries;
}

const emailRow = {
  id: "e1",
  externalId: "gmail-1",
  subject: "Lunch on Friday?",
  from: "friend@example.com",
  to: "me@example.com",
  snippet: "Are you free?",
  hasUnsubscribe: false,
  listId: null,
  isNoreply: false,
  recipientCount: 1,
};

function fixtures(extra: [unknown, unknown[]][] = []) {
  return new Map<unknown, unknown[]>([
    [emails, [emailRow]],
    [
      emailTags,
      [{ name: "archivable", source: "llm", confidence: 0.9, classifiedAt: new Date("2026-10-11T10:06:00Z") }],
    ],
    ...extra,
  ]);
}

const llmReply = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });

const fetchMock = vi.fn<typeof fetch>();

const call = (id: string) =>
  POST(new Request(`https://sift.test/api/diagnostics/emails/${id}/classify`, { method: "POST" }), {
    params: { id },
  });

function expectNoWrites() {
  for (const write of [db.insert, db.update, db.delete, db.execute, db.transaction]) {
    expect(write).not.toHaveBeenCalled();
  }
}

describe("POST /api/diagnostics/emails/[id]/classify", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.mocked(getCurrentSession).mockResolvedValue({ user: { id: "user-1" } });
    fetchMock.mockImplementation(async () =>
      llmReply('{"tag":"quick_action","confidence":0.92,"reason":"Asks a question"}')
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("returns 401 without a session and does nothing", async () => {
    vi.mocked(getCurrentSession).mockResolvedValue(null);

    const response = await call("e1");

    expect(response.status).toBe(401);
    expect(db.select).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it("returns 404 for an email that isn't the caller's, without classifying it", async () => {
    const queries = mockDb(new Map());

    const response = await call("someone-elses-email");

    expect(response.status).toBe(404);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(emails);
    expect(queries[0].sql).toContain('"user_id"');
    expect(queries[0].params).toContain("user-1");
    expect(fetchMock).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it("returns the LLM's proposal next to the current tags and writes nothing", async () => {
    const queries = mockDb(fixtures());

    const response = await call("gmail-1");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      email: { id: "e1", externalId: "gmail-1" },
      proposed: { tag: "quick_action", source: "llm", confidence: 0.92, reason: "Asks a question" },
      outcome: "tagged",
      threshold: 0.7,
      currentTags: [
        { name: "archivable", source: "llm", confidence: 0.9, classifiedAt: "2026-10-11T10:06:00.000Z" },
      ],
    });
    expect(queries.find((q) => q.table === classificationCorrections)!.params).toContain("user-1");
    expectNoWrites();
  });

  it("applies learned corrections without calling the LLM or writing", async () => {
    // Same sender, list and subject clears the pattern threshold.
    const listEmail = { ...emailRow, listId: "l1" };
    mockDb(
      fixtures([
        [emails, [listEmail]],
        [classificationCorrections, [{ newTagId: "tag-a", correctionContext: listEmail }]],
        [tags, [{ name: "asana_task" }]],
      ])
    );

    const body = await (await call("e1")).json();

    expect(body.proposed).toMatchObject({ tag: "asana_task", source: "pattern", confidence: 0.85 });
    expect(fetchMock).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it("applies the rule engine without calling the LLM or writing", async () => {
    mockDb(fixtures([[emails, [{ ...emailRow, subject: "Invitation: planning" }]]]));

    const body = await (await call("e1")).json();

    expect(body.proposed).toMatchObject({ tag: "quick_action", source: "rule" });
    expect(fetchMock).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it("marks a below-threshold guess as no_match", async () => {
    mockDb(fixtures());
    fetchMock.mockResolvedValue(llmReply('{"tag":"archivable","confidence":0.4,"reason":"Unsure"}'));

    const body = await (await call("e1")).json();

    expect(body.outcome).toBe("no_match");
    expectNoWrites();
  });

  it("reports an LLM failure without recording an attempt", async () => {
    mockDb(fixtures());
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));

    const body = await (await call("e1")).json();

    expect(body.outcome).toBe("error");
    expect(body.proposed).toMatchObject({ tag: null, reason: "Classification failed: OpenAI API error: 401" });
    expectNoWrites();
  });

  it("returns 500 without an OpenAI key and records nothing", async () => {
    mockDb(fixtures());
    vi.stubEnv("OPENAI_API_KEY", "");

    const response = await call("e1");

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "OpenAI API key not configured" });
    expectNoWrites();
  });
});
