/**
 * A task manager's API rejected the stored token. Todoist and Crew tokens have
 * no expiry date, so this is the only sign that one has stopped working.
 */
export class ProviderUnauthorizedError extends Error {}
