import { NextResponse } from "next/server";
import type { ReauthRequiredError } from "@/lib/services/token";

/**
 * Whether `error` signals that a provider grant is dead (see {@link ReauthRequiredError}).
 *
 * Detection is by the stable `code` marker rather than `instanceof` so it stays
 * correct when the token module is mocked in tests or duplicated by bundling.
 */
export function isReauthRequired(error: unknown): error is ReauthRequiredError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "REAUTH_REQUIRED"
  );
}

/**
 * If `error` signals that a provider grant is dead, returns a 401 response
 * carrying a machine-readable re-auth signal the client (web or mobile) can act
 * on. Otherwise returns null so the caller can fall through to its generic
 * error handling.
 */
export function reauthErrorResponse(error: unknown): NextResponse | null {
  if (isReauthRequired(error)) {
    return NextResponse.json(
      {
        error: error.message,
        code: "REAUTH_REQUIRED",
        provider: error.provider,
      },
      { status: 401 }
    );
  }
  return null;
}
