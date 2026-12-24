import { describe, expect, it } from "vitest";
import { getUnsubscribeTarget } from "./unsubscribe";

const userEmail = "me@example.com";

function compose(url: string) {
  const target = getUnsubscribeTarget(url, userEmail);
  expect(target?.kind).toBe("email");
  const href = new URL(target!.href);
  expect(href.origin + href.pathname).toBe("https://mail.google.com/mail/");
  return Object.fromEntries(href.searchParams);
}

describe("getUnsubscribeTarget", () => {
  it("opens web links unchanged", () => {
    const href = "https://news.example.com/u?id=1&t=a%2Bb";
    expect(getUnsubscribeTarget(href, userEmail)).toEqual({ kind: "page", href });
  });

  it("turns a mailto link into a prefilled Gmail compose window", () => {
    expect(compose("mailto:unsub+a1@example.com?subject=Remove%20me&body=id%3D1+2")).toEqual({
      view: "cm",
      fs: "1",
      authuser: userEmail,
      to: "unsub+a1@example.com",
      su: "Remove me",
      body: "id=1+2",
    });
  });

  it("ignores extra recipients the sender put in the link", () => {
    const params = compose("mailto:unsub@example.com?cc=a@example.com&bcc=b@example.com");
    expect(params).toEqual({ view: "cm", fs: "1", authuser: userEmail, to: "unsub@example.com" });
  });

  it.each([
    "mailto:unsub@example.com,other@example.com",
    "mailto:unsub@example.com%2Cother@example.com",
    "mailto:unsub@example.com;other@example.com",
  ])("keeps only the first address of %s", (url) => {
    expect(compose(url).to).toBe("unsub@example.com");
  });

  it("keeps text that isn't valid percent-encoding", () => {
    expect(compose("mailto:unsub@example.com?subject=100%").su).toBe("100%");
  });

  it.each([null, "", "mailto:", "javascript:alert(1)", "ftp://example.com"])(
    "returns null for %s",
    (url) => {
      expect(getUnsubscribeTarget(url, userEmail)).toBeNull();
    }
  );
});
