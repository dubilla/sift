import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ConnectedApps from "./ConnectedApps";

const connection = {
  id: "connection",
  name: "Claude",
  createdAt: "2026-01-15T20:00:00.000Z",
  lastUsedAt: null,
};

function mockFetch(deleteStatus: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "DELETE"
        ? new Response("{}", { status: deleteStatus })
        : Response.json({ connections: [connection] })
    )
  );
}

describe("ConnectedApps", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("removes an app once it's disconnected", async () => {
    mockFetch(200);
    render(<ConnectedApps mcpUrl="https://sift.example.com/api/mcp" />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Claude" }));
    await waitFor(() => expect(screen.getByText("No apps connected yet.")).toBeInTheDocument());
  });

  it("keeps the app and says so when disconnecting fails", async () => {
    mockFetch(500);
    render(<ConnectedApps mcpUrl="https://sift.example.com/api/mcp" />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Claude" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't disconnect Claude");
    expect(screen.getByText("Claude")).toBeInTheDocument();
  });
});
