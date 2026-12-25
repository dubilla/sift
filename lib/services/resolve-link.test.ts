import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveArticleUrl } from "./resolve-link";

const CLICK = "https://acme.us1.list-manage.com/track/click?u=a&id=1";
const fetchMock = vi.fn();

const redirectTo = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

const requested = () => fetchMock.mock.calls.map(([url]) => String(url));

describe("resolveArticleUrl", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns other links unchanged without requesting them", async () => {
    const url = "https://blog.example/post?utm_source=nl";
    expect(await resolveArticleUrl(url)).toBe(url);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns the clean article URL without requesting the article", async () => {
    fetchMock.mockResolvedValueOnce(
      redirectTo("https://blog.example/post?id=2&utm_source=nl&mc_eid=9")
    );
    expect(await resolveArticleUrl(CLICK)).toBe("https://blog.example/post?id=2");
    expect(requested()).toEqual([CLICK]);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
  });

  it("follows one tracker to another, and relative redirects", async () => {
    const next = "https://u1.ct.sendgrid.net/ls/click?upn=x";
    fetchMock
      .mockResolvedValueOnce(redirectTo("/track/click?u=a&id=2", 307))
      .mockResolvedValueOnce(redirectTo(next))
      .mockResolvedValueOnce(redirectTo("https://blog.example/post"));
    expect(await resolveArticleUrl(CLICK)).toBe("https://blog.example/post");
    expect(requested()).toEqual([
      CLICK,
      "https://acme.us1.list-manage.com/track/click?u=a&id=2",
      next,
    ]);
  });

  it("reads a destination embedded in the redirect", async () => {
    fetchMock.mockResolvedValueOnce(
      redirectTo("https://www.google.com/url?q=https%3A%2F%2Fblog.example%2Fpost")
    );
    expect(await resolveArticleUrl(CLICK)).toBe("https://blog.example/post");
  });

  it("never requests an internal address", async () => {
    fetchMock.mockResolvedValueOnce(
      redirectTo("http://169.254.169.254/latest/meta-data")
    );
    await resolveArticleUrl(CLICK);
    expect(requested()).toEqual([CLICK]);
  });

  it.each([
    "https://acme.us1.list-manage.com/unsubscribe?u=a",
    "https://blog.example/unsubscribe",
    "https://ad.doubleclick.net/ddm/clk/1",
    "https://x.com/intent/tweet?text=hi",
    "mailto:a@example.com",
  ])("finds no article at %s", async (location) => {
    fetchMock.mockResolvedValueOnce(redirectTo(location));
    expect(await resolveArticleUrl(CLICK)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("finds no article when the tracker answers with a page", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 200 }));
    expect(await resolveArticleUrl(CLICK)).toBeNull();
  });

  it("finds no article when the request fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("timeout"));
    expect(await resolveArticleUrl(CLICK)).toBeNull();
  });

  it("gives up on a redirect loop", async () => {
    fetchMock.mockImplementation(async () => redirectTo(CLICK));
    expect(await resolveArticleUrl(CLICK)).toBeNull();
    expect(fetchMock.mock.calls.length).toBeLessThan(10);
  });
});
