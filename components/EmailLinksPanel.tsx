"use client";

import { useId, useMemo, useState } from "react";
import { extractEmailLinks } from "@/lib/utils/email-links";

interface EmailLinksPanelProps {
  emailId: string;
  bodyHtml: string;
}

type LinkStatus =
  | { state: "saving" }
  | { state: "saved" }
  | { state: "error"; message: string };

export default function EmailLinksPanel({
  emailId,
  bodyHtml,
}: EmailLinksPanelProps) {
  const links = useMemo(() => extractEmailLinks(bodyHtml), [bodyHtml]);
  const [statuses, setStatuses] = useState<Record<string, LinkStatus>>({});
  const [isOpen, setIsOpen] = useState(false);
  const listId = useId();

  if (links.length === 0) return null;

  const setStatus = (url: string, status: LinkStatus) =>
    setStatuses((prev) => ({ ...prev, [url]: status }));

  const handleSave = async (url: string) => {
    setStatus(url, { state: "saving" });
    try {
      const response = await fetch("/api/reader/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emailId, url }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Failed to save to Reader");
      }
      setStatus(url, { state: "saved" });
    } catch (err) {
      setStatus(url, {
        state: "error",
        message: err instanceof Error ? err.message : "Failed to save to Reader",
      });
    }
  };

  return (
    <section
      aria-label="Links in this email"
      className="mb-3 rounded-lg border border-slate-200 bg-white"
    >
      <h4 className="text-xs font-semibold text-slate-600">
        <button
          type="button"
          onClick={() => setIsOpen((prev) => !prev)}
          aria-expanded={isOpen}
          aria-controls={listId}
          className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left cursor-pointer hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${
            isOpen ? "rounded-t-lg border-b border-slate-200" : "rounded-lg"
          }`}
        >
          <span>Links in this email ({links.length})</span>
          <svg
            aria-hidden="true"
            className={`h-4 w-4 flex-shrink-0 transition-transform ${
              isOpen ? "rotate-180" : ""
            }`}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M19 9l-7 7-7-7"
            />
          </svg>
        </button>
      </h4>
      <ul
        id={listId}
        hidden={!isOpen}
        className="divide-y divide-slate-100 max-h-80 overflow-y-auto"
      >
        {links.map(({ url, title, tracked, openOnly }) => {
          const status = statuses[url];
          const isSaving = status?.state === "saving";
          const isSaved = status?.state === "saved";
          const label = isSaved
            ? "Saved to Reader"
            : isSaving
              ? "Saving to Reader"
              : "Save to Reader";
          return (
            <li key={url} className="flex items-center gap-3 px-3 py-2">
              <div className="flex-1 min-w-0">
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={url}
                  className="block truncate text-sm text-slate-800 hover:text-blue-600 hover:underline cursor-pointer"
                >
                  {title}
                </a>
                <p className="truncate text-xs text-slate-500">
                  {openOnly
                    ? "Open it to save it from your browser"
                    : tracked
                      ? "Goes through a click tracker"
                      : new URL(url).hostname.replace(/^www\./, "")}
                </p>
                {status?.state === "error" && (
                  <p role="alert" className="text-xs text-red-700">
                    {status.message}
                  </p>
                )}
              </div>
              {!openOnly && (
                <button
                  onClick={() => handleSave(url)}
                  disabled={isSaving || isSaved}
                  aria-label={`${label}: ${title}`}
                  className={`flex-shrink-0 px-2.5 py-1 text-xs font-semibold rounded-lg transition-colors cursor-pointer disabled:cursor-not-allowed ${
                    isSaved
                      ? "text-green-700 bg-green-50"
                      : "text-amber-700 bg-amber-50 hover:bg-amber-100 disabled:opacity-50"
                  }`}
                >
                  {label}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
