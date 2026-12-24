import {
  PROVIDER_TIMEOUT_MS,
  ProviderRateLimitedError,
  ProviderUnauthorizedError,
} from "./provider-error";

const READER_API_BASE = "https://readwise.io";
const DEFAULT_RETRY_AFTER_SECONDS = 60;

export interface SaveToReaderParams {
  url: string;
  html?: string;
  title?: string;
  tags?: string[];
  location?: "new" | "later" | "shortlist" | "archive" | "feed";
}

export interface SavedReaderDocument {
  id: string;
  url: string;
  /** Reader already had a document with this URL and returned that one. */
  alreadySaved?: true;
}

interface ReaderSaveResponse {
  id: string;
  url: string;
}

function readRetryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get("retry-after") ?? NaN);
  return (Number.isFinite(seconds) ? Math.max(seconds, 1) : DEFAULT_RETRY_AFTER_SECONDS) * 1000;
}

export async function saveToReader(
  accessToken: string,
  params: SaveToReaderParams
): Promise<SavedReaderDocument> {
  const response = await fetch(`${READER_API_BASE}/api/v3/save/`, {
    method: "POST",
    headers: {
      Authorization: `Token ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      url: params.url,
      html: params.html,
      title: params.title,
      tags: params.tags,
      location: params.location,
    }),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });

  if (!response.ok) {
    const error = await response.text();
    console.error(`Reader API error (${response.status}):`, error);
    const message = `Reader API error: ${response.status}`;
    if (response.status === 401) throw new ProviderUnauthorizedError(message);
    if (response.status === 429) {
      throw new ProviderRateLimitedError(message, readRetryAfterMs(response));
    }
    throw new Error(message);
  }

  const data = (await response.json()) as ReaderSaveResponse;
  return {
    id: data.id,
    url: data.url,
    ...(response.status === 200 ? { alreadySaved: true as const } : {}),
  };
}

export async function validateToken(accessToken: string): Promise<boolean> {
  try {
    const response = await fetch(`${READER_API_BASE}/api/v2/auth/`, {
      headers: { Authorization: `Token ${accessToken}` },
    });
    return response.ok;
  } catch {
    return false;
  }
}
