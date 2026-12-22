import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
}));

import { db } from "@/db";
import { classifyAndStore } from "./classify-batch";

const dbMock = db as unknown as {
  select: ReturnType<typeof vi.fn>;
  insert: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};

function mockEmail(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: crypto.randomUUID(),
    externalId: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    threadId: null,
    subject: "Quick question about Thursday",
    from: "colleague@example.com",
    to: "user@example.com",
    snippet: "Can you look at this before the meeting?",
    date: new Date(),
    archivedAt: null,
    deletedAt: null,
    hasUnsubscribe: false,
    unsubscribeUrl: null,
    createdAt: new Date(),
    listId: null,
    isNoreply: false,
    recipientCount: 1,
    classificationAttemptedAt: null,
    classificationOutcome: null,
    classificationReason: null,
    ...overrides,
  } as Parameters<typeof classifyAndStore>[0];
}

const tagsByName = new Map(
  ["archivable", "quick_action", "asana_task", "unsubscribable"].map((name) => [name, { id: crypto.randomUUID() }])
);

describe("classifyAndStore through the real classifier pipeline", () => {
  const fetchMock = vi.fn<typeof fetch>();
  let set: ReturnType<typeof vi.fn>;
  let values: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockReset();

    dbMock.select.mockReset().mockReturnValue({
      from: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([]) }) }) }),
    });
    values = vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) });
    dbMock.insert.mockReset().mockReturnValue({ values });
    set = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    dbMock.update.mockReset().mockReturnValue({ set });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("records a rule-engine match as tagged without calling the LLM", async () => {
    const email = mockEmail({ isNoreply: true, subject: "Your order confirmation", from: "no-reply@shop.example" });

    const stored = await classifyAndStore(email, "key", email.userId, tagsByName);

    expect(stored.outcome).toBe("tagged");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ emailId: email.id, source: "rule" }));
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        classificationAttemptedAt: expect.any(Date),
        classificationOutcome: "tagged",
        classificationReason: expect.stringMatching(/^archivable via rule \(0\.85\): /),
      })
    );
  });

  it("records an llmClassify failure as an error with the provider message", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: "invalid_api_key" } }), { status: 401 })
    );
    const email = mockEmail();

    const stored = await classifyAndStore(email, "bad-key", email.userId, tagsByName);

    expect(stored.outcome).toBe("error");
    expect(values).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        classificationOutcome: "error",
        classificationReason: "Classification failed: OpenAI API error: 401 (invalid_api_key)",
      })
    );
  });

  it("records an LLM answer below the threshold as no_match", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"tag":"quick_action","confidence":0.4,"reason":"unsure"}' } }],
        }),
        { status: 200 }
      )
    );
    const email = mockEmail();

    const stored = await classifyAndStore(email, "key", email.userId, tagsByName);

    expect(stored.outcome).toBe("no_match");
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        classificationOutcome: "no_match",
        classificationReason: "quick_action via llm (0.40): unsure",
      })
    );
  });
});
