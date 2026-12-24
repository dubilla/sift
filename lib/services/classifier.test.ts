// @vitest-environment node
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => {
  const { createPgliteDb } = await import("@/lib/test-utils/pglite-db");
  return { db: await createPgliteDb() };
});

import { db } from "@/db";
import { tags } from "@/db/schema";
import { createEmail, createUser } from "@/lib/test-utils/task-managers";
import { classifyEmail, type EmailForClassification } from "./classifier";
import { correctEmail } from "./correct-tag";

const FROM = "Shop <no-reply@shop.example.com>";

const tagIds: Record<string, string> = {};
let userId: string;

/** Matches the built-in rule that makes receipts archivable. */
function receipt(values: Partial<EmailForClassification> = {}): EmailForClassification {
  return {
    id: crypto.randomUUID(),
    to: null,
    subject: "Payment receipt for March",
    from: FROM,
    snippet: null,
    hasUnsubscribe: false,
    listId: null,
    isNoreply: true,
    recipientCount: 1,
    ...values,
  };
}

async function correct(subject: string, tag: string) {
  const email = await createEmail(userId, { from: FROM, subject });
  await correctEmail(userId, email.id, tagIds[tag]);
}

beforeAll(async () => {
  for (const name of ["archivable", "quick_action"]) {
    const [tag] = await db.insert(tags).values({ name, displayName: name }).returning();
    tagIds[name] = tag.id;
  }
});

beforeEach(async () => {
  userId = (await createUser()).id;
});

describe("classifyEmail", () => {
  it("uses the built-in rule when nothing was corrected", async () => {
    expect(await classifyEmail(receipt(), "key", userId)).toMatchObject({
      tag: "archivable",
      source: "rule",
    });
  });

  it("lets a correction of similar mail beat the built-in rule", async () => {
    await correct("Payment receipt for February", "quick_action");

    expect(await classifyEmail(receipt(), "key", userId)).toMatchObject({
      tag: "quick_action",
      source: "pattern",
    });
  });

  it("leaves other mail from the sender to the built-in rule", async () => {
    await correct("Payment receipt for February", "quick_action");

    expect(
      await classifyEmail(receipt({ subject: "Shipping confirmation" }), "key", userId)
    ).toMatchObject({ tag: "archivable", source: "rule" });
  });

  it("matches the sender's address whatever its case or display name", async () => {
    await correct("Payment receipt for February", "quick_action");

    expect(
      await classifyEmail(receipt({ from: "Shop Billing <No-Reply@shop.example.com>" }), "key", userId)
    ).toMatchObject({ tag: "quick_action", source: "pattern" });
  });

  it("follows the newest matching correction", async () => {
    await correct("Payment receipt for January", "archivable");
    await correct("Payment receipt for February", "quick_action");

    expect(await classifyEmail(receipt(), "key", userId)).toMatchObject({ tag: "quick_action" });
  });

  it("ignores another user's corrections", async () => {
    await correct("Payment receipt for February", "quick_action");
    const other = await createUser();

    expect(await classifyEmail(receipt(), "key", other.id)).toMatchObject({ source: "rule" });
  });
});
