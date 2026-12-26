import { describe, expect, it } from "vitest";
import { extractEmailLinks } from "./email-links";

const a = (href: string, text = "A post") => `<a href="${href}">${text}</a>`;
const urls = (html: string) => extractEmailLinks(html).map((l) => l.url);

describe("extractEmailLinks", () => {
  it("returns links in document order with their text", () => {
    const html = `<p>${a("https://blog.example.com/one", "Post\n  <b>one</b>")}</p>
      <p>${a("https://other.example/two?id=2&amp;p=1", "Post two")}</p>`;
    expect(extractEmailLinks(html)).toEqual([
      { url: "https://blog.example.com/one", title: "Post one" },
      { url: "https://other.example/two?id=2&p=1", title: "Post two" },
    ]);
  });

  it("returns nothing for an empty body", () => {
    expect(extractEmailLinks("")).toEqual([]);
  });

  it.each([
    "mailto:a@example.com",
    "tel:+123",
    "javascript:alert(1)",
    "#top",
    "/relative",
    "",
  ])("skips non-web href %j", (href) => {
    expect(urls(a(href))).toEqual([]);
  });

  it.each([
    ["https://example.com/unsubscribe?id=1", "Leave"],
    ["https://example.com/list?action=unsubscribe", "Leave"],
    ["https://example.com/email-preferences", "Leave"],
    ["https://example.com/x", "Unsubscribe from this list"],
    ["https://example.com/x", "Click here to unsubscribe"],
    ["https://example.com/x", "Manage your email preferences"],
    ["https://example.com/x", "View this email in your browser"],
    ["https://example.com/x", "Privacy Policy"],
    ["https://www.facebook.com/sharer/sharer.php?u=https://example.com", "Share"],
    ["https://x.com/intent/tweet?url=https://example.com", "Tweet"],
    ["https://example.com/hero.png", "Image"],
  ])("skips %s (%s)", (href, text) => {
    expect(urls(a(href, text))).toEqual([]);
  });

  it("skips 'here' inside an unsubscribe sentence only", () => {
    expect(
      urls(`<p>To unsubscribe, click ${a("https://example.com/x", "here")}.</p>
        <p>The new post is ${a("https://example.com/y", "here")}.</p>`)
    ).toEqual(["https://example.com/y"]);
  });

  it("keeps articles that are about unsubscribing", () => {
    const url = "https://example.com/why-people-unsubscribe";
    expect(urls(a(url, "Why people unsubscribe"))).toEqual([url]);
  });

  it("skips links inside a footer but ignores footer classes on body", () => {
    expect(
      urls(`<body class="has-footer">${a("https://example.com/keep")}
        <table class="mcnFooterBlock"><tr><td>${a("https://example.com/1")}</td></tr></table>
        <div id="email-footer">${a("https://example.com/2")}</div>
        <footer>${a("https://example.com/3")}</footer></body>`)
    ).toEqual(["https://example.com/keep"]);
  });

  it("skips ad and analytics links without matching lookalike domains", () => {
    expect(
      urls(
        a("https://ad.doubleclick.net/ddm/clk/1", "Ad") +
          a("https://www.google-analytics.com/collect?v=1", "Pixel") +
          a("https://notdoubleclick.net/post")
      )
    ).toEqual(["https://notdoubleclick.net/post"]);
  });

  it.each([
    "https://acme.us1.list-manage.com/track/click?u=abc&id=1&e=2",
    "https://mandrillapp.com/track/click/123/example.com?p=abc",
    "https://u123.ct.sendgrid.net/ls/click?upn=abc",
    "https://trk.klclick.com/ls/click?upn=abc",
    "https://d1.na1.hubspotlinks.com/Ctc/abc/def",
    "https://email.mg.mailgun.org/c/abc",
    "https://e.customeriomail.com/e/c/abc/def",
    "https://x1.mjt.lu/lnk/abc/1/def",
    "https://r20.rs6.net/tn.jsp?f=abc",
    "https://click.exct.net/?qs=abc",
  ])("keeps the opaque click link %s, marked as tracked", (href) => {
    expect(extractEmailLinks(a(href))).toEqual([
      { url: href, title: "A post", tracked: true },
    ]);
  });

  it("marks click links that only redirect browsers as open-only", () => {
    const url = "https://link.mail.beehiiv.com/ss/c/abc/1/def/h1/xyz";
    expect(extractEmailLinks(a(url))).toEqual([
      { url, title: "A post", tracked: true, openOnly: true },
    ]);
  });

  it.each([
    "https://acme.us1.list-manage.com/profile?u=abc",
    "https://acme.us1.list-manage.com/unsubscribe?u=abc",
    "https://email.mg.mailgun.org/u/abc",
    "https://acme.us1.list-manage.com:8443/track/click?u=abc",
  ])("skips the non-click tracker URL %s", (href) => {
    expect(urls(a(href))).toEqual([]);
  });

  describe("with opaque click links", () => {
    const click = (id: string, content: string) =>
      a(`https://acme.us1.list-manage.com/track/click?u=abc&id=${id}`, content);
    const titles = (html: string) =>
      extractEmailLinks(html).map((l) => l.title);

    it("lists a story once when its image, headline and button differ in URL", () => {
      expect(
        titles(
          click("a1", '<img src="x">') +
            `<h2>${click("a2", "First story")}</h2>` +
            click("a3", "Read more") +
            click("b1", '<img src="x" alt="Second story">') +
            `<h2>Second story</h2>${click("b2", "Read more")}`
        )
      ).toEqual(["First story", "Second story"]);
    });

    it("titles a generic link with the heading above it", () => {
      expect(
        titles(`<h2>Unlinked headline</h2><p>Intro</p>${click("1", "Read more")}`)
      ).toEqual(["Unlinked headline"]);
    });

    it("skips a generic link with no heading, but keeps its described twin", () => {
      expect(
        titles(
          click("1", "Read more") + click("2", "here") + click("1", "The story")
        )
      ).toEqual(["The story"]);
    });

    it.each([
      "Unsubscribe",
      "Update your preferences",
      "View this email in your browser",
      "Share",
      "Forward to a friend",
      "Follow us on LinkedIn",
      "Twitter",
      '<img alt="Facebook icon">',
      '<img alt="Acme logo">',
      '<img alt="View in browser">',
    ])("skips %s", (content) => {
      expect(titles(click("1", content))).toEqual([]);
    });

    it.each(["Twitter is changing", "Sharing is caring", "新しい記事"])(
      "keeps the story %s",
      (title) => {
        expect(titles(click("1", title))).toEqual([title]);
      }
    );

    it("skips them in the footer", () => {
      expect(titles(`<footer>${click("1", "Our story")}</footer>`)).toEqual([]);
    });
  });

  it.each([
    "https://tracking.example.net/CL0/https:%2F%2Fexample.com%2Fpost%3Futm_source=x/1/0100/sig=4",
    "https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Fpost&sa=D",
    "https://nam01.safelinks.protection.outlook.com/?url=https%3A%2F%2Fexample.com%2Fpost&data=1",
    `https://click.convertkit-mail.com/abc/def/${btoa("https://example.com/post")}`,
    `https://substack.com/redirect/2/${btoa('{"e":"https://example.com/post","p":1}').replace(/=+$/, "")}.sig?`,
  ])("unwraps the destination embedded in %s", (href) => {
    expect(urls(a(href))).toEqual(["https://example.com/post"]);
  });

  it("applies the filters to the unwrapped destination", () => {
    expect(
      urls(a("https://t.example.net/CL0/https:%2F%2Fexample.com%2Funsubscribe/1/x"))
    ).toEqual([]);
  });

  it("leaves query params that merely contain a URL alone", () => {
    const url = "https://example.com/read?url=https%3A%2F%2Fother.example%2F";
    expect(urls(a(url))).toEqual([url]);
  });

  it("dedupes by canonical URL and keeps the most descriptive title", () => {
    expect(
      extractEmailLinks(
        `<a href="https://www.example.com/post?utm_source=nl&b=2&a=1"><img src="x"></a>` +
          a("https://example.com/post/?a=1&b=2#comments", "Read more") +
          a("http://example.com/post?b=2&a=1&mc_eid=9", "The real headline") +
          a("https://example.com/post?a=1&b=3", "Different page")
      )
    ).toEqual([
      { url: "https://www.example.com/post?b=2&a=1", title: "The real headline" },
      { url: "https://example.com/post?a=1&b=3", title: "Different page" },
    ]);
  });

  it("falls back to image alt text, then to the URL", () => {
    expect(
      extractEmailLinks(
        `<a href="https://example.com/a"><img alt="Cover story" src="x"></a>
         <a href="https://www.example.com/b/"><img src="x"></a>`
      ).map((l) => l.title)
    ).toEqual(["Cover story", "example.com/b"]);
  });
});
