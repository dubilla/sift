import { describe, expect, it } from "vitest";
import {
  areSimilar,
  calculateSimilarity,
  type EmailMetadata,
  SIMILARITY_THRESHOLD,
} from "./similarity";

const BANK = "First Bank <alerts@firstbank.example.com>";

function email(values: Partial<EmailMetadata>): EmailMetadata {
  return {
    from: BANK,
    subject: "Your payment is due on 03/14",
    listId: null,
    isNoreply: true,
    hasUnsubscribe: false,
    ...values,
  };
}

function matches(a: Partial<EmailMetadata>, b: Partial<EmailMetadata>) {
  return areSimilar(email(a), email(b), SIMILARITY_THRESHOLD.HIGH);
}

describe("mail without a List-Id", () => {
  it("matches the same sender with the same subject", () => {
    expect(calculateSimilarity(email({}), email({ subject: "Your payment is due on 04/14" }))).toBe(1);
  });

  it("matches the same sender with a reworded subject", () => {
    expect(
      matches(
        { subject: "Your credit card payment is due soon" },
        { subject: "Reminder: credit card payment due tomorrow" }
      )
    ).toBe(true);
  });

  it("doesn't match on the sender alone", () => {
    expect(matches({}, { subject: "Earn 5% cash back at grocery stores" })).toBe(false);
    expect(matches({ subject: null }, { subject: null })).toBe(false);
  });

  it("doesn't count filler words or the sender's name as a similar subject", () => {
    expect(matches({}, { subject: "Your new card offer is here" })).toBe(false);
    expect(
      matches({ subject: "First Bank: payment due" }, { subject: "First Bank: summer travel deals" })
    ).toBe(false);
  });

  it("doesn't match on one shared word among others", () => {
    expect(matches({ subject: "Payment received" }, { subject: "Payment due" })).toBe(false);
    expect(matches({ subject: "Payment received" }, { subject: "Payment due tomorrow" })).toBe(false);
  });

  it("matches from half of the subject's words up", () => {
    expect(
      matches({ subject: "Payment due" }, { subject: "Reminder: payment due tomorrow" })
    ).toBe(true);
    expect(
      matches({ subject: "Payment due" }, { subject: "Final reminder: payment due tomorrow" })
    ).toBe(false);
  });

  it("matches when the only word is shared", () => {
    expect(matches({ subject: "Your statement" }, { subject: "Your new statement" })).toBe(true);
  });

  it("doesn't match another sender with the same subject", () => {
    expect(matches({}, { from: "Other Bank <alerts@otherbank.example.com>" })).toBe(false);
    expect(matches({}, { from: "First Bank <offers@firstbank.example.com>" })).toBe(false);
  });
});

describe("mail with a List-Id", () => {
  const listId = "<weekly.example.com>";

  it("matches the same sender and list whatever the subject", () => {
    const a = email({ listId, subject: "Pricing experiments" });
    const b = email({ listId, subject: "Hiring slowdown" });

    expect(calculateSimilarity(a, b)).toBeCloseTo(0.8);
    expect(areSimilar(a, b, SIMILARITY_THRESHOLD.HIGH)).toBe(true);
  });

  it("doesn't match when the lists differ or only one email has one", () => {
    expect(matches({ listId }, { listId: "<offers.example.com>" })).toBe(false);
    expect(matches({ listId }, { listId: null })).toBe(false);
  });
});
