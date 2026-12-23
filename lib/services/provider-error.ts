/**
 * A task manager's API rejected the stored token. Todoist and Crew tokens have
 * no expiry date, so this is the only sign that one has stopped working.
 */
export class ProviderUnauthorizedError extends Error {}

/** Longest wait for a task manager's API. A create that times out may still have gone through. */
export const PROVIDER_TIMEOUT_MS = 15_000;
