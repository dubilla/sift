"use client";

import { useState } from "react";
import type { AuthorizationParams } from "@/lib/oauth/protocol";

export default function AuthorizationForm({ params }: { params: AuthorizationParams }) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choose = async (approved: boolean) => {
    setIsSubmitting(true);
    setError(null);
    try {
      const response = await fetch("/api/oauth/authorizations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved, params }),
      });
      if (response.status === 401) {
        throw new Error("You've been signed out of Sift. Refresh this page to sign in again.");
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      window.location.assign(data.redirectTo);
    } catch (err) {
      setError((err instanceof Error && err.message) || "Something went wrong. Try again.");
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-3">
      {error && (
        <div role="alert" className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
          {error}
        </div>
      )}
      <div className="flex gap-2">
        <button
          onClick={() => choose(true)}
          disabled={isSubmitting}
          className="flex-1 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          Allow
        </button>
        <button
          onClick={() => choose(false)}
          disabled={isSubmitting}
          className="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
