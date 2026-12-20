import { describe, it, expect } from "vitest";
import { parseSearchQuery, isEmptySearchQuery, escapeLikePattern } from "./search-query";

describe("parseSearchQuery", () => {
  it("returns an empty query for blank input", () => {
    expect(isEmptySearchQuery(parseSearchQuery(""))).toBe(true);
    expect(isEmptySearchQuery(parseSearchQuery("   "))).toBe(true);
  });

  it("parses bare words", () => {
    expect(parseSearchQuery("Invitation  party")).toEqual({ text: ["Invitation", "party"], from: [], subject: [] });
  });

  it("parses operators case-insensitively", () => {
    expect(parseSearchQuery("from:marketing@amazon.com SUBJECT:sale")).toEqual({
      text: [],
      from: ["marketing@amazon.com"],
      subject: ["sale"],
    });
  });

  it("parses quoted phrases for bare words and operators", () => {
    expect(parseSearchQuery('"big sale" subject:"your order" from:"Jane Doe"')).toEqual({
      text: ["big sale"],
      from: ["Jane Doe"],
      subject: ["your order"],
    });
  });

  it("handles mixed terms", () => {
    expect(parseSearchQuery('hello from:bob subject:"re: x" world')).toEqual({
      text: ["hello", "world"],
      from: ["bob"],
      subject: ["re: x"],
    });
  });

  it("ignores operators with no value and treats unknown operators as words", () => {
    expect(parseSearchQuery("from: foo:bar")).toEqual({ text: ["foo:bar"], from: [], subject: [] });
  });

  it("tolerates an unterminated quote", () => {
    expect(parseSearchQuery('subject:"your ord')).toEqual({ text: [], from: [], subject: ["your ord"] });
  });
});

describe("escapeLikePattern", () => {
  it("escapes %, _ and backslash", () => {
    expect(escapeLikePattern("50%_off\\")).toBe("50\\%\\_off\\\\");
  });
});
