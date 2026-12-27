// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => {
  const { createPgliteDb } = await import("@/lib/test-utils/pglite-db");
  return { db: await createPgliteDb() };
});
vi.mock("@/lib/services/classifier", () => ({ classifyEmail: vi.fn(), CONFIDENCE_THRESHOLD: 0.7 }));

import { classifyEmail } from "@/lib/services/classifier";
import { createEmail, createUser } from "@/lib/test-utils/task-managers";
import { classifyUntaggedBacklog } from "./classify-batch";

describe("classifyUntaggedBacklog", () => {
  beforeEach(() => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.mocked(classifyEmail).mockResolvedValue({ tag: null, confidence: 0, source: "llm", reason: "n/a" });
  });

  it("leaves emails stored moments ago to the sync that stored them", async () => {
    const { id: userId } = await createUser();
    const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);
    await createEmail(userId, { createdAt: secondsAgo(30) });
    const cutOff = await createEmail(userId, { createdAt: secondsAgo(120) });

    await classifyUntaggedBacklog(userId);

    expect(vi.mocked(classifyEmail).mock.calls.map(([email]) => email.id)).toEqual([cutOff.id]);
  });
});
