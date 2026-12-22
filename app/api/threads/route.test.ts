import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { GET } from "./route";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    execute: vi.fn(),
  },
}));

import { auth } from "@/auth";
import { db } from "@/db";

const dialect = new PgDialect();

// Compile the SQL passed to db.execute so tests can assert on the real query
function executedQuery() {
  const query = vi.mocked(db.execute).mock.calls[0][0] as SQL;
  return dialect.sqlToQuery(query);
}

function signIn(userId = "user123") {
  vi.mocked(auth).mockResolvedValue({ user: { id: userId } } as any);
}

describe("GET /api/threads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 401 when user is not authenticated", async () => {
    vi.mocked(auth).mockResolvedValue(null as any);

    const response = await GET(new Request("http://localhost/api/threads"));
    const data = await response.json();

    expect(response.status).toBe(401);
    expect(data.error).toBe("Unauthorized");
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("returns threads from the query", async () => {
    signIn();
    const mockThreads = [
      {
        threadId: "thread-1",
        subject: "Test Subject 1",
        from: "sender1@example.com",
        snippet: "This is snippet 1",
        date: "2024-01-15T00:00:00.000Z",
        messageCount: 3,
        smartTag: "archivable",
      },
      {
        threadId: "thread-2",
        subject: "Test Subject 2",
        from: "sender2@example.com",
        snippet: "This is snippet 2",
        date: "2024-01-14T00:00:00.000Z",
        messageCount: 1,
        smartTag: null,
      },
    ];
    vi.mocked(db.execute).mockResolvedValue(mockThreads as any);

    const response = await GET(new Request("http://localhost/api/threads"));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.threads).toEqual(mockThreads);
    expect(data.page).toBe(1);
    expect(data.limit).toBe(100);
    expect(data.hasMore).toBe(false);
  });

  it("scopes the query to the current user", async () => {
    signIn("user-abc");
    vi.mocked(db.execute).mockResolvedValue([] as any);

    await GET(new Request("http://localhost/api/threads"));

    expect(executedQuery().params).toContain("user-abc");
  });

  it("paginates with limit and offset from the query string", async () => {
    signIn();
    vi.mocked(db.execute).mockResolvedValue([] as any);

    await GET(new Request("http://localhost/api/threads?page=3&limit=20"));

    const { sql, params } = executedQuery();
    expect(sql).toMatch(/LIMIT \$\d+\s+OFFSET \$\d+/);
    expect(params).toEqual(expect.arrayContaining([20, 40]));
  });

  it("prefers an explicit offset over the page-derived one", async () => {
    signIn();
    vi.mocked(db.execute).mockResolvedValue([] as any);

    await GET(new Request("http://localhost/api/threads?page=3&limit=20&offset=17"));

    const { params } = executedQuery();
    expect(params).toEqual(expect.arrayContaining([20, 17]));
    expect(params).not.toContain(40); // page-derived offset is ignored
  });

  it("ignores an invalid offset", async () => {
    signIn();
    vi.mocked(db.execute).mockResolvedValue([] as any);

    await GET(new Request("http://localhost/api/threads?page=3&limit=20&offset=-5"));

    expect(executedQuery().params).toEqual(expect.arrayContaining([20, 40]));
  });

  it("reports hasMore when a full page is returned", async () => {
    signIn();
    const fullPage = Array.from({ length: 2 }, (_, i) => ({ threadId: `t-${i}` }));
    vi.mocked(db.execute).mockResolvedValue(fullPage as any);

    const response = await GET(new Request("http://localhost/api/threads?limit=2"));
    const data = await response.json();

    expect(data.hasMore).toBe(true);
  });

  it("returns empty array when no threads found", async () => {
    signIn();
    vi.mocked(db.execute).mockResolvedValue([] as any);

    const response = await GET(new Request("http://localhost/api/threads"));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.threads).toEqual([]);
    expect(data.hasMore).toBe(false);
  });

  it("filters by tag name with a confidence threshold", async () => {
    signIn();
    vi.mocked(db.execute).mockResolvedValue([] as any);

    await GET(new Request("http://localhost/api/threads?tag=archivable"));

    const { sql, params } = executedQuery();
    expect(sql).toMatch(/AND EXISTS \(/);
    expect(sql).toMatch(/t\.name = \$\d+/);
    expect(params).toContain("archivable");
  });

  it("filters to emails without a visible tag when tag=unclassified", async () => {
    signIn();
    vi.mocked(db.execute).mockResolvedValue([] as any);

    await GET(new Request("http://localhost/api/threads?tag=unclassified"));

    const { sql, params } = executedQuery();
    expect(sql).toMatch(/AND NOT EXISTS \(/);
    // Emails with only a hidden low-confidence guess still count as unclassified
    expect(sql).toMatch(/WHERE et\.email_id = e\.id AND et\.confidence >= 0\.7/);
    expect(params).not.toContain("unclassified");
  });

  it("applies no tag filter by default", async () => {
    signIn();
    vi.mocked(db.execute).mockResolvedValue([] as any);

    await GET(new Request("http://localhost/api/threads"));

    expect(executedQuery().sql).not.toMatch(/EXISTS/);
  });

  describe("q search filter", () => {
    async function run(q: string, extra = "") {
      signIn();
      vi.mocked(db.execute).mockResolvedValue([] as any);
      await GET(new Request(`http://localhost/api/threads?q=${encodeURIComponent(q)}${extra}`));
      return executedQuery();
    }

    it("adds no search clause without q", async () => {
      signIn();
      vi.mocked(db.execute).mockResolvedValue([] as any);
      await GET(new Request("http://localhost/api/threads"));
      expect(executedQuery().sql).not.toMatch(/ILIKE/);
    });

    it("matches bare words against subject, from and snippet", async () => {
      const { sql, params } = await run("Invitation");
      expect(sql).toMatch(/e\.subject ILIKE \$\d+ OR e\."from" ILIKE \$\d+ OR e\.snippet ILIKE \$\d+/);
      expect(params).toContain("%Invitation%");
    });

    it("requires every bare word to match", async () => {
      const { sql, params } = await run("big sale");
      expect(sql.match(/e\.snippet ILIKE/g)).toHaveLength(2);
      expect(params).toContain("%big%");
      expect(params).toContain("%sale%");
    });

    it("applies from: to the from column only", async () => {
      const { sql, params } = await run("from:marketing@amazon.com");
      expect(sql).toMatch(/AND e\."from" ILIKE \$\d+/);
      expect(sql).not.toMatch(/e\.snippet ILIKE/);
      expect(params).toContain("%marketing@amazon.com%");
    });

    it("applies quoted subject: phrases to the subject column", async () => {
      const { sql, params } = await run('subject:"your order"');
      expect(sql).toMatch(/AND e\.subject ILIKE \$\d+/);
      expect(params).toContain("%your order%");
    });

    it("escapes wildcards and parameterizes values", async () => {
      const { sql, params } = await run("50%_off");
      expect(params).toContain("%50\\%\\_off%");
      expect(sql).not.toContain("50%");
    });

    it("combines with the tag filter and scopes to non-archived emails", async () => {
      const { sql, params } = await run("from:bob", "&tag=newsletter");
      expect(sql).toMatch(/t\.name = \$\d+/);
      expect(sql).toMatch(/e\."from" ILIKE/);
      expect(sql).toMatch(/e\.archived_at IS NULL/);
      expect(params).toContain("newsletter");
      expect(params).toContain("%bob%");
    });
  });

  it("returns how many threads match, counted with the same conditions as the list", async () => {
    signIn("user-abc");
    vi.mocked(db.execute)
      .mockResolvedValueOnce([{ threadId: "thread-1" }] as any)
      .mockResolvedValueOnce([{ total: 342 }] as any);

    const response = await GET(
      new Request("http://localhost/api/threads?limit=1&q=from:bob&tag=newsletter")
    );

    expect((await response.json()).totalMatching).toBe(342);
    const count = dialect.sqlToQuery(vi.mocked(db.execute).mock.calls[1][0] as SQL);
    expect(count.sql).toContain("COUNT(DISTINCT e.thread_id)");
    expect(count.params[0]).toBe("user-abc");
    expect(count.params).toEqual(expect.arrayContaining(["newsletter", "%bob%"]));
    expect(executedQuery().params).toEqual(expect.arrayContaining(count.params));
  });

  it.each(["", "?tag=newsletter", "?q=%20", "?q=from:"])(
    "doesn't count matches without a search (query string: '%s')",
    async (queryString) => {
      signIn();
      vi.mocked(db.execute).mockResolvedValue([] as any);

      const response = await GET(new Request(`http://localhost/api/threads${queryString}`));

      expect((await response.json()).totalMatching).toBeNull();
      expect(db.execute).toHaveBeenCalledTimes(1);
    }
  );

  it("returns 500 on database error", async () => {
    signIn();
    vi.mocked(db.execute).mockRejectedValue(new Error("Database error"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await GET(new Request("http://localhost/api/threads"));
    const data = await response.json();

    expect(response.status).toBe(500);
    expect(data.error).toBe("Failed to fetch threads");
  });
});
