import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { batchArchiveEmails, getFullEmail, parseListUnsubscribe } from "./gmail";

describe("parseListUnsubscribe", () => {
  it.each([
    ["<https://example.com/u?id=1>", "https://example.com/u?id=1"],
    ["<mailto:unsub@example.com?subject=stop>", "mailto:unsub@example.com?subject=stop"],
    ["<mailto:unsub@example.com>, <https://example.com/u>", "https://example.com/u"],
    ["<HTTPS://example.com/U>", "https://example.com/U"],
    ["<https://example.com/\r\n u?id=1>", "https://example.com/u?id=1"],
  ])("finds the target in %j", (header, url) => {
    expect(parseListUnsubscribe(header)).toEqual({ hasUnsubscribe: true, url });
  });

  it.each(["", "https://example.com/u", "<tel:123>"])("finds no target in %j", (header) => {
    expect(parseListUnsubscribe(header)).toEqual({ hasUnsubscribe: false, url: null });
  });
});

describe("getFullEmail", () => {
  // The Google client can hold on to the first fetch it sees, so the tests share one.
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("doesn't start the timeout over when the Google client retries", async () => {
    let timeouts = 0;
    fetchMock.mockImplementation(async (_url: unknown, { signal }: RequestInit) => {
      if (!signal!.aborted) {
        await new Promise((resolve) => signal!.addEventListener("abort", resolve));
        timeouts++;
      }
      throw signal!.reason;
    });

    await expect(getFullEmail("token", "m1", { timeout: 20 })).rejects.toThrow();
    expect(timeouts).toBe(1);
  });

  it("still retries a Gmail server error within the timeout", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ id: "m1", payload: {} }));

    await expect(getFullEmail("token", "m1", { timeout: 5_000 })).resolves.toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("batchArchiveEmails", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    global.fetch = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([429, 503])("retries a %i and succeeds", async (status) => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce({ ok: false, status } as Response)
      .mockResolvedValueOnce({ ok: true } as Response);

    const result = batchArchiveEmails("token", ["m1"]);
    await vi.runAllTimersAsync();

    await expect(result).resolves.toBeUndefined();
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("gives up after three rate-limited attempts", async () => {
    vi.mocked(global.fetch).mockResolvedValue({ ok: false, status: 429 } as Response);

    const result = expect(batchArchiveEmails("token", ["m1"])).rejects.toThrow(
      "Failed to archive emails via Gmail API"
    );
    await vi.runAllTimersAsync();

    await result;
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  it("doesn't retry other errors", async () => {
    vi.mocked(global.fetch).mockResolvedValue({ ok: false, status: 400 } as Response);

    await expect(batchArchiveEmails("token", ["m1"])).rejects.toThrow();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
