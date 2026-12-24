"use client";

import { useEffect, useState } from "react";

interface Connection {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

function formatDate(value: string): string {
  return new Date(value).toLocaleDateString(undefined, { dateStyle: "medium" });
}

export default function ConnectedApps({ mcpUrl }: { mcpUrl: string }) {
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = async () => {
      try {
        const response = await fetch("/api/oauth/connections");
        if (!response.ok) throw new Error();
        setConnections((await response.json()).connections);
      } catch {
        setError("Couldn't load your connected apps. Refresh to try again.");
      }
    };
    load();
  }, []);

  const disconnect = async (connection: Connection) => {
    setDisconnectingId(connection.id);
    setError(null);
    try {
      const response = await fetch(`/api/oauth/connections/${connection.id}`, { method: "DELETE" });
      if (!response.ok && response.status !== 404) throw new Error();
      setConnections((current) => current?.filter(({ id }) => id !== connection.id) ?? null);
    } catch {
      setError(`Couldn't disconnect ${connection.name}. Try again.`);
    }
    setDisconnectingId(null);
  };

  return (
    <div className="bg-white rounded-lg shadow-md p-6">
      <h2 className="text-lg font-semibold text-gray-900">Connected apps</h2>
      <p className="text-sm text-gray-500 mt-1">
        AI apps that can read your inbox, archive threads and correct tags. To connect one, add this
        MCP server URL to it:
      </p>
      <code className="mt-3 block p-3 bg-gray-100 rounded-lg text-sm text-gray-900 break-all select-all">
        {mcpUrl}
      </code>

      {error && (
        <div role="alert" className="mt-4 p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
          {error}
        </div>
      )}

      {connections === null && !error && <p className="mt-4 text-sm text-gray-500">Loading...</p>}
      {connections?.length === 0 && (
        <p className="mt-4 text-sm text-gray-500">No apps connected yet.</p>
      )}
      {connections && connections.length > 0 && (
        <ul className="mt-4 divide-y divide-gray-200">
          {connections.map((connection) => (
            <li key={connection.id} className="py-3 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="font-medium text-gray-900 truncate">{connection.name}</p>
                <p className="text-sm text-gray-500">
                  Connected {formatDate(connection.createdAt)} ·{" "}
                  {connection.lastUsedAt
                    ? `Last used ${formatDate(connection.lastUsedAt)}`
                    : "Not used yet"}
                </p>
              </div>
              <button
                onClick={() => disconnect(connection)}
                disabled={disconnectingId !== null}
                aria-label={`Disconnect ${connection.name}`}
                className="px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
