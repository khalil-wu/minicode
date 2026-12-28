import { describe, expect, it } from "vitest";
import { classifyBrowserInput, normalizeBrowserInput, parseHttpUrl, parseLocalFileUrl } from "./network-target";

describe("browser HTTP input", () => {
  it.each([
    ["http://127.42.0.7:3000", "127.42.0.7"],
    ["https://fda.gov/docs", "fda.gov"],
    ["http://[::ffff:192.168.1.10]/app", "[::ffff:c0a8:10a]"],
    ["http://[fe90::1]/app", "[fe90::1]"],
  ])("preserves valid target %s for the desktop permission owner", (url, hostname) => {
    expect(parseHttpUrl(url)?.hostname).toBe(hostname);
  });

  it.each(["file:///C:/private", "https://user:password@example.test", "http://example.test:invalid", ""])(
    "rejects invalid browser input %s", (url) => expect(parseHttpUrl(url)).toBeNull(),
  );
});

describe("native manual local file input", () => {
  it.each(["file:///Volumes/D/AI%E6%B5%8B%E8%AF%95/page.html", "file:///C:/project/page.htm", "file://localhost/tmp/page.html"])(
    "preserves a native local file URL %s", url => expect(parseLocalFileUrl(url)?.protocol).toBe("file:"),
  );
  it.each(["file://remote-share/private/page.html", "javascript:alert(1)", "https://example.com", ""])(
    "does not treat %s as a local file", url => expect(parseLocalFileUrl(url)).toBeNull(),
  );
});

describe("W7FE5-05: Codex CQzT browser input classification", () => {
  it.each([
    ["localhost?debug=1", "http://localhost?debug=1", "url"],
    ["localhost.:3000/app", "http://localhost.:3000/app", "url"],
    ["127.0.0.1:3000#app", "http://127.0.0.1:3000#app", "url"],
    ["0.0.0.0:4173/demo", "http://0.0.0.0:4173/demo", "url"],
    ["[::1]:5173/app", "http://[::1]:5173/app", "url"],
    ["[0:0:0:0:0:0:0:1]:3000/app", "http://[0:0:0:0:0:0:0:1]:3000/app", "url"],
    ["[::ffff:127.0.0.1]:3000/app", "http://[::ffff:127.0.0.1]:3000/app", "url"],
    ["[::ffff:7f00:1]/app", "http://[::ffff:7f00:1]/app", "url"],
    ["[0:0::ffff:127.0.0.1]:8080", "http://[0:0::ffff:127.0.0.1]:8080", "url"],
    ["[::127.0.0.1]/app", "https://[::127.0.0.1]/app", "url"],
    ["[::]/app", "https://[::]/app", "url"],
    ["[::ffff:0.0.0.0]/app", "https://[::ffff:0.0.0.0]/app", "url"],
    ["[::ffff:192.168.1.10]/app", "https://[::ffff:192.168.1.10]/app", "url"],
    ["example.com?q=1", "https://example.com?q=1", "url"],
    ["docs.python.org#top", "https://docs.python.org#top", "url"],
    ["devbox:5173/app", "https://devbox:5173/app", "url"],
    ["192.168.1.10:8080/status", "https://192.168.1.10:8080/status", "url"],
    ["[fe80::1]:8080/test", "https://[fe80::1]:8080/test", "url"],
    ["example.xn--fiqs8s/path", "https://example.xn--fiqs8s/path", "url"],
    ["about:blank", "about:blank", "url"],
    ["/Users/alice/index.html", "file:///Users/alice/index.html", "url"],
    ["C:\\project\\index.html", "file:///C:/project/index.html", "url"],
  ] as const)("classifies URL %s -> %s", (input, expectedUrl, expectedKind) => {
    expect(classifyBrowserInput(input)).toEqual({ url: expectedUrl, kind: expectedKind });
  });

  it.each([
    "example.com search terms",
    "https://example.com with spaces",
    "how to fix react hook",
    "999.999.999.999",
    "127.0.0.01",
    "0177.0.0.1",
    "00.0.0.0",
    "127.0.0.1.",
    "[::ffff:sub.localhost]",
    "[::ffff:127.0.0.01]",
    "[::1%lo0]",
    "[::1",
    "::1]",
  ])("routes %s to search", (input) => {
    expect(classifyBrowserInput(input)?.kind).toBe("search");
    expect(normalizeBrowserInput(input)).toContain("google.com/search?q=");
  });
});
