/**
 * An outside service's API rejected the stored token. Todoist, Crew and Reader
 * tokens have no expiry date, so this is the only sign that one has stopped working.
 */
export class ProviderUnauthorizedError extends Error {}

/** An outside service's API is refusing calls until `retryAfterMs` has passed. */
export class ProviderRateLimitedError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number
  ) {
    super(message);
  }
}

/** Longest wait for an outside service's API. A write that times out may still have gone through. */
export const PROVIDER_TIMEOUT_MS = 15_000;
