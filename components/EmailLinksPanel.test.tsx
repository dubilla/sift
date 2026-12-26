import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import EmailMessage from "./EmailMessage";

vi.mock("@/lib/hooks/useUserTimezone", () => ({ useUserTimezone: () => null }));

const post = (n: number) =>
  `<p><a href="https://blog.example/${n}">Post ${n}</a></p>`;

function renderMessage(bodyHtml: string, readerConnected = true) {
  render(
    <EmailMessage
      id="email-a"
      from="News <news@example.com>"
      to="me@example.com"
      date="2024-01-15T10:00:00Z"
      subject="Weekly"
      bodyHtml={bodyHtml}
      bodyText=""
      readerConnected={readerConnected}
    />
  );
}

const header = (count: number) =>
  screen.getByRole("button", { name: `Links in this email (${count})` });

const saveButton = (title: string) =>
  screen.getByRole("button", { name: `Save to Reader: ${title}` });

describe("email links panel", () => {
  beforeEach(() => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true }),
    });
  });

  it("saves only the clicked link", async () => {
    renderMessage(post(1) + post(2));
    fireEvent.click(header(2));
    fireEvent.click(saveButton("Post 2"));

    expect(
      await screen.findByRole("button", { name: "Saved to Reader: Post 2" })
    ).toBeDisabled();
    expect(saveButton("Post 1")).toBeEnabled();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [path, init] = vi.mocked(fetch).mock.calls[0];
    expect(path).toBe("/api/reader/save");
    expect(JSON.parse(init!.body as string)).toEqual({
      emailId: "email-a",
      url: "https://blog.example/2",
    });
  });

  it("shows the error on the link and allows a retry", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      json: () => Promise.resolve({ error: "Failed to save to Reader" }),
    } as Response);
    renderMessage(post(1));
    fireEvent.click(header(1));
    fireEvent.click(saveButton("Post 1"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Failed to save to Reader"
    );
    fireEvent.click(saveButton("Post 1"));
    await screen.findByRole("button", { name: "Saved to Reader: Post 1" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says a link goes through a click tracker instead of naming its host", () => {
    renderMessage(
      post(1) +
        '<a href="https://acme.us1.list-manage.com/track/click?u=a&id=1">Big story</a>'
    );
    fireEvent.click(header(2));

    expect(screen.getByText("blog.example")).toBeInTheDocument();
    expect(screen.getByText("Goes through a click tracker")).toBeInTheDocument();
    expect(screen.queryByText(/list-manage/)).toBeNull();
    expect(saveButton("Big story")).toBeEnabled();
  });

  it("offers no save on a link the server can't follow", () => {
    renderMessage(
      '<a href="https://link.mail.beehiiv.com/ss/c/abc/1/def/h1/xyz">Big story</a>'
    );
    fireEvent.click(header(1));

    const panel = screen.getByRole("region", { name: "Links in this email" });
    expect(
      within(panel).getByRole("link", { name: "Big story" })
    ).toBeInTheDocument();
    expect(
      screen.getByText("Open it to save it from your browser")
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save to Reader/ })).toBeNull();
  });

  it("starts collapsed and toggles every link from the header", () => {
    renderMessage([1, 2, 3, 4, 5, 6, 7].map(post).join(""));
    const count = () =>
      screen.queryAllByRole("button", { name: /^Save to Reader: / }).length;

    expect(header(7)).toHaveAttribute("aria-expanded", "false");
    expect(count()).toBe(0);
    const panel = screen.getByRole("region", { name: "Links in this email" });
    expect(within(panel).queryByRole("link")).toBeNull();

    fireEvent.click(header(7));
    expect(header(7)).toHaveAttribute("aria-expanded", "true");
    expect(count()).toBe(7);

    fireEvent.click(header(7));
    expect(count()).toBe(0);
  });

  it("keeps save statuses through collapsing and reopening", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      json: () => Promise.resolve({ error: "Reader is down" }),
    } as Response);
    renderMessage(post(1) + post(2));
    fireEvent.click(header(2));
    fireEvent.click(saveButton("Post 1"));
    await screen.findByRole("alert");
    fireEvent.click(saveButton("Post 2"));
    await screen.findByRole("button", { name: "Saved to Reader: Post 2" });

    fireEvent.click(header(2));
    fireEvent.click(header(2));

    expect(screen.getByRole("alert")).toHaveTextContent("Reader is down");
    expect(
      screen.getByRole("button", { name: "Saved to Reader: Post 2" })
    ).toBeDisabled();
  });

  it("opens each message's panel independently", () => {
    renderMessage(post(1));
    renderMessage(post(2) + post(3));
    fireEvent.click(header(2));

    expect(header(1)).toHaveAttribute("aria-expanded", "false");
    expect(header(2)).toHaveAttribute("aria-expanded", "true");
    expect(header(1).getAttribute("aria-controls")).not.toBe(
      header(2).getAttribute("aria-controls")
    );
  });

  it("is hidden without links or without a Reader connection", () => {
    renderMessage("<p>No links</p>");
    renderMessage(post(1), false);
    expect(
      screen.queryByRole("region", { name: "Links in this email" })
    ).toBeNull();
  });
});
