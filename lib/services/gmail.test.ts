import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { batchArchiveEmails } from "./gmail";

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
