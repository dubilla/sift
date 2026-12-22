import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import EmailList from "./EmailList";

vi.mock("./EmailMessage", () => ({ default: () => null }));
vi.mock("./FilterModal", () => ({ default: () => null }));
vi.mock("./CreateAsanaTaskModal", () => ({ default: () => null }));
vi.mock("./CreateTodoistTaskModal", () => ({ default: () => null }));
vi.mock("./SyncProgress", () => ({ SyncProgress: () => null }));
vi.mock("@/lib/hooks/useBackgroundSync", () => ({
  useBackgroundSync: () => ({ syncState: { status: "idle" }, startSync: vi.fn() }),
}));

const TODOIST_PATH = "M21 3H3v18h18V3zm-2.5 7.5l-5.25 3-5.25-3V8l5.25 3 5.25-3v2.5z";
const ASANA_PATH =
  "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 3.75a2.5 2.5 0 110 5 2.5 2.5 0 010-5zm-4.58 7.5a2.5 2.5 0 110 5 2.5 2.5 0 010-5zm9.16 0a2.5 2.5 0 110 5 2.5 2.5 0 010-5z";

const mockThread = {
  threadId: "thread-1",
  subject: "Test email subject",
  from: "Sender <sender@example.com>",
  snippet: "Email snippet",
  date: "2024-01-15T10:00:00Z",
  messageCount: 1,
  hasUnsubscribe: false,
  unsubscribeUrl: null,
  latestEmailId: "email-1",
  smartTag: null,
  smartTagIcon: null,
  smartTagColor: null,
};

function setupFetch(taskManager: string) {
  global.fetch = vi.fn().mockImplementation((url: string) => {
    if (url === "/api/user-settings") {
      return Promise.resolve({
        json: () => Promise.resolve({ settings: { taskManager } }),
      });
    }
    if (url.startsWith("/api/threads")) {
      return Promise.resolve({
        json: () => Promise.resolve({ threads: [mockThread], total: 1 }),
      });
    }
    if (url === "/api/emails/classify") {
      return Promise.resolve({
        json: () => Promise.resolve({ tags: [] }),
      });
    }
    return Promise.resolve({ json: () => Promise.resolve({}) });
  });
}

describe("EmailList — select all matching a search", () => {
  const page = Array.from({ length: 3 }, (_, i) => ({
    ...mockThread,
    threadId: `thread-${i}`,
    latestEmailId: `email-${i}`,
  }));

  let archiveBodies: unknown[];

  function setup(search: string, archiveResult: object | null, totalMatching = 342) {
    window.history.replaceState(null, "", `/${search}`);
    archiveBodies = [];
    let archived = false;
    global.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/threads/bulk-archive") {
        archiveBodies.push(JSON.parse(init!.body as string));
        archived = archiveResult !== null;
        return { ok: archived, json: async () => archiveResult ?? {} };
      }
      if (url.startsWith("/api/threads")) {
        return {
          ok: true,
          json: async () =>
            archived
              ? { threads: [], hasMore: false, totalMatching: 0 }
              : { threads: page, hasMore: totalMatching > page.length, totalMatching },
        };
      }
      return { ok: true, json: async () => ({}) };
    });
    render(<EmailList userEmail="test@example.com" />);
  }

  const selectPage = async () => fireEvent.click(await screen.findByTitle("Select all"));
  const selectAllMatching = async () =>
    fireEvent.click(
      await screen.findByRole("button", { name: "Select all 342 threads matching this search" })
    );
  const clickArchive = (count: number) =>
    fireEvent.click(screen.getByRole("button", { name: `Archive ${count}` }));

  afterEach(() => {
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
  });

  it("archives by filter and reports the server's count, not the earlier one", async () => {
    setup("?q=from:marketing@amazon.com", { archivedThreadCount: 345, failedThreadCount: 0 });

    await selectPage();
    expect(screen.getByText(/All 3 threads on this page are selected\./)).toBeTruthy();
    await selectAllMatching();
    expect(screen.getByText(/All 342 threads matching this search are selected\./)).toBeTruthy();
    clickArchive(342);

    expect((await screen.findByRole("status")).textContent).toBe("Archived 345 threads");
    expect(archiveBodies).toEqual([
      expect.objectContaining({ q: "from:marketing@amazon.com" }),
    ]);
    expect(archiveBodies[0]).not.toHaveProperty("threadIds");
    await waitFor(() => expect(screen.queryAllByText("Test email subject")).toHaveLength(0));
  });

  it("says how many couldn't be archived", async () => {
    setup("?q=sale", { archivedThreadCount: 330, failedThreadCount: 12 });

    await selectPage();
    await selectAllMatching();
    clickArchive(342);

    expect((await screen.findByRole("status")).textContent).toBe(
      "Archived 330 of 342. 12 couldn't be archived."
    );
  });

  it("archives only the page's threads when the banner isn't used", async () => {
    setup("?q=sale", { archivedThreadCount: 3, failedThreadCount: 0 });

    await selectPage();
    clickArchive(3);

    expect((await screen.findByRole("status")).textContent).toBe("Archived 3 threads");
    expect(archiveBodies).toEqual([{ threadIds: ["thread-0", "thread-1", "thread-2"] }]);
  });

  it.each([
    ["without a search", "", 342],
    ["when every match is already listed", "?q=sale", 3],
  ])("doesn't offer it %s", async (_, search, totalMatching) => {
    setup(search, null, totalMatching);

    await selectPage();

    expect(screen.getByRole("button", { name: "Archive 3" })).toBeTruthy();
    expect(screen.queryByText(/matching this search/)).toBeNull();
  });
});

describe("EmailList — Create task button icon", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("desktop button (title='Create task')", () => {
    it("renders the Todoist icon when taskManager is todoist", async () => {
      setupFetch("todoist");
      render(<EmailList userEmail="test@example.com" />);

      await waitFor(() => {
        const btn = screen.getByTitle("Create task");
        const path = btn.querySelector("path");
        expect(path?.getAttribute("d")).toBe(TODOIST_PATH);
      });
    });

    it("renders the Asana icon when taskManager is asana", async () => {
      setupFetch("asana");
      render(<EmailList userEmail="test@example.com" />);

      await waitFor(() => {
        const btn = screen.getByTitle("Create task");
        const path = btn.querySelector("path");
        expect(path?.getAttribute("d")).toBe(ASANA_PATH);
      });
    });

    it("defaults to the Asana icon before user-settings loads", async () => {
      // Delay the user-settings response so we can observe the default state
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url === "/api/user-settings") {
          return new Promise(() => {}); // never resolves
        }
        if (url.startsWith("/api/threads")) {
          return Promise.resolve({
            json: () => Promise.resolve({ threads: [mockThread], total: 1 }),
          });
        }
        return Promise.resolve({ json: () => Promise.resolve({ tags: [] }) });
      });

      render(<EmailList userEmail="test@example.com" />);

      await waitFor(() => {
        const btn = screen.getByTitle("Create task");
        const path = btn.querySelector("path");
        expect(path?.getAttribute("d")).toBe(ASANA_PATH);
      });
    });
  });

  describe("mobile menu 'Create task' item", () => {
    async function openMobileMenu() {
      // Wait for the thread row to appear, then open its "More actions" menu
      const moreBtn = await screen.findByTitle("More actions");
      fireEvent.click(moreBtn);
    }

    // The mobile menu item has no title attribute; the desktop button has title="Create task"
    function getMobileCreateTaskBtn() {
      return screen
        .getAllByRole("button", { name: /create task/i })
        .find((el) => !el.hasAttribute("title"))!;
    }

    it("renders the Todoist icon when taskManager is todoist", async () => {
      setupFetch("todoist");
      render(<EmailList userEmail="test@example.com" />);

      await openMobileMenu();

      const path = getMobileCreateTaskBtn().querySelector("path");
      expect(path?.getAttribute("d")).toBe(TODOIST_PATH);
    });

    it("renders the Asana icon when taskManager is asana", async () => {
      setupFetch("asana");
      render(<EmailList userEmail="test@example.com" />);

      await openMobileMenu();

      const path = getMobileCreateTaskBtn().querySelector("path");
      expect(path?.getAttribute("d")).toBe(ASANA_PATH);
    });
  });
});

describe("EmailList — keyboard shortcuts help", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function renderLoaded() {
    setupFetch("asana");
    render(<EmailList userEmail="test@example.com" />);
    await screen.findByLabelText("Search inbox");
  }

  it("opens the shortcuts overlay when ? is pressed", async () => {
    await renderLoaded();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.keyDown(window, { key: "?", shiftKey: true });

    const dialog = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    expect(dialog.textContent).toContain("Archive");
    expect(dialog.textContent).toContain("Create task");
  });

  it("closes the overlay on Escape", async () => {
    await renderLoaded();
    fireEvent.keyDown(window, { key: "?", shiftKey: true });
    await screen.findByRole("dialog");

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closes the overlay when ? is pressed again", async () => {
    await renderLoaded();
    fireEvent.keyDown(window, { key: "?", shiftKey: true });
    await screen.findByRole("dialog");

    fireEvent.keyDown(window, { key: "?", shiftKey: true });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("ignores ? while typing in the search box", async () => {
    await renderLoaded();

    fireEvent.keyDown(screen.getByLabelText("Search inbox"), { key: "?", shiftKey: true });

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not archive while the overlay is open", async () => {
    await renderLoaded();
    fireEvent.keyDown(window, { key: "?", shiftKey: true });
    await screen.findByRole("dialog");

    fireEvent.keyDown(window, { key: "e" });

    const fetchMock = global.fetch as ReturnType<typeof vi.fn>;
    const archiveCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/archive"));
    expect(archiveCalls).toHaveLength(0);
  });
});
