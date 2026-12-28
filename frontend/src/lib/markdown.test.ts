import { describe, expect, it } from "vitest";
import {
  createMarkdownHeadingIdAssigner,
  decodeMarkdownFragment,
  extractInlineCitationIndexes,
  markdownHeadingSlug,
  preprocessMarkdownHtmlDetails,
} from "./markdown";

describe("Markdown helpers", () => {
  it("extracts positive inline citation indexes once", () => {
    expect([...extractInlineCitationIndexes("See [2], [1], [2], and [0].")]).toEqual([2, 1]);
  });

  it("binds prose citations without treating code examples or indexing expressions as sources", () => {
    const content = "Example `value[1]` and `[2]`.\n\n```md\n[3]\n```\n\n    [4]\n\n> See [5].\n\nSee [6], array[7], and [8](https://example.test).";
    expect([...extractInlineCitationIndexes(content)]).toEqual([5, 6]);
  });

  it("creates deterministic heading slugs", () => {
    expect(markdownHeadingSlug("  API_Über!  ")).toBe("api-über");
    expect(markdownHeadingSlug("***")).toBe("section");
  });

  it("preserves malformed URI fragments instead of breaking Markdown rendering", () => {
    expect(decodeMarkdownFragment("hello%20world")).toBe("hello world");
    expect(decodeMarkdownFragment("broken%fragment")).toBe("broken%fragment");
  });

  it("keeps positionless duplicate heading IDs distinct and stable per render", () => {
    const headingId = createMarkdownHeadingIdAssigner("scope");
    const firstRender = [headingId("Overview"), headingId("Overview")];

    headingId.reset();

    expect(firstRender).toEqual(["scope-overview", "scope-overview-2"]);
    expect([headingId("Overview"), headingId("Overview")]).toEqual(firstRender);
  });

  it("restarts heading ordinals when positions shift between renders", () => {
    const headingId = createMarkdownHeadingIdAssigner("scope");
    expect([headingId("Overview", 8), headingId("Overview", 16)]).toEqual([
      "scope-overview",
      "scope-overview-2",
    ]);

    headingId.reset();

    expect([headingId("Overview", 2), headingId("Overview", 10)]).toEqual([
      "scope-overview",
      "scope-overview-2",
    ]);
  });

  it("keeps duplicate heading IDs distinct from an actual suffixed title", () => {
    const headingId = createMarkdownHeadingIdAssigner("scope");
    const ids = [headingId("Overview"), headingId("Overview"), headingId("Overview-2"), headingId("Overview")];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(["scope-overview", "scope-overview-2", "scope-overview-2-2", "scope-overview-3"]);
    headingId.reset();
    expect([headingId("Overview-2"), headingId("Overview"), headingId("Overview")])
      .toEqual(["scope-overview-2", "scope-overview", "scope-overview-3"]);
  });

  it("matches the native R48 closed and open details preprocessing fixtures", () => {
    expect(preprocessMarkdownHtmlDetails(
      "<details><summary>R48_SUMMARY</summary>\n\nR48_DETAILS_BODY **强调**\n\n</details>",
    )).toBe(":::github-details{summary=\"R48_SUMMARY\"}\nR48_DETAILS_BODY **强调**\n:::");
    expect(preprocessMarkdownHtmlDetails(
      "<details open><summary>R48_OPEN_SUMMARY</summary>\n\nR48_OPEN_BODY\n\n</details>",
    )).toBe(":::github-details{summary=\"R48_OPEN_SUMMARY\" open=\"true\"}\nR48_OPEN_BODY\n:::");
  });

  it("converts independent top-level details with up to three leading spaces", () => {
    const source = "Before\n\n  <details><summary>A</summary>One</details>\n\n   <details><summary>B</summary>Two</details>\n\n> <details><summary>C</summary>Three</details>\n\n- <details><summary>D</summary>Four</details>";
    expect(preprocessMarkdownHtmlDetails(source)).toBe(
      "Before\n\n  :::github-details{summary=\"A\"}\nOne\n:::\n\n   :::github-details{summary=\"B\"}\nTwo\n:::\n\n> <details><summary>C</summary>Three</details>\n\n- <details><summary>D</summary>Four</details>",
    );
  });

  it("normalizes summary whitespace while preserving body spaces and CRLF offsets", () => {
    const source = "<DETAILS\tOPEN><SUMMARY>  Hello\n \"世界\"\t</SUMMARY>\r\n \t\r\n  **body**  \r\n\t\r\n</DETAILS>";
    expect(preprocessMarkdownHtmlDetails(source)).toBe(
      ":::github-details{summary=\"Hello \\\"世界\\\"\" open=\"true\"}\n  **body**  \n:::",
    );
  });

  it("preserves HTML, alert markers, extra blank lines and ordinary body whitespace", () => {
    const source = "<details><summary>Title</summary>  leading  \n\n\n<div>A</div>\n\n> [!NOTE]\n> literal\n\n  trailing  </details>";
    expect(preprocessMarkdownHtmlDetails(source)).toBe(
      ":::github-details{summary=\"Title\"}\n  leading  \n\n\n<div>A</div>\n\n> [!NOTE]\n> literal\n\n  trailing  \n:::",
    );
  });

  it.each([
    ["backtick fence", "```html\n<details><summary>Code</summary>Body</details>\n```"],
    ["tilde fence", "~~~html\n<details><summary>Code</summary>Body</details>\n~~~"],
    ["indented code", "    <details><summary>Code</summary>Body</details>"],
    ["tab-indented code", "\t<details><summary>Code</summary>Body</details>"],
    ["inline code", "`<details><summary>Code</summary>Body</details>`"],
  ])("keeps details inside %s literal while converting a following prose block", (_name, code) => {
    const source = `${code}\n\n<details><summary>Visible</summary>Body</details>`;
    expect(preprocessMarkdownHtmlDetails(source)).toBe(
      `${code}\n\n:::github-details{summary=\"Visible\"}\nBody\n:::`,
    );
  });

  it("keeps closed and unfinished HTML comments literal", () => {
    const comment = "<!--\n<details><summary>Comment</summary>Body</details>\n-->";
    expect(preprocessMarkdownHtmlDetails(
      `${comment}\n\n<details><summary>Visible</summary>Body</details>`,
    )).toBe(`${comment}\n\n:::github-details{summary=\"Visible\"}\nBody\n:::`);
    const unfinished = "<!--\n<details><summary>Comment</summary>Body</details>";
    expect(preprocessMarkdownHtmlDetails(unfinished)).toBe(unfinished);
  });

  it("does not treat masked code or comment details as nested disclosures", () => {
    const codeBody = "```html\n<details><summary>Code</summary>Body</details>\n```\n\nEnd";
    expect(preprocessMarkdownHtmlDetails(
      `<details><summary>Outer</summary>\n\n${codeBody}\n</details>`,
    )).toBe(`:::github-details{summary=\"Outer\"}\n${codeBody}\n:::`);
    expect(preprocessMarkdownHtmlDetails(
      "<details><summary>Outer</summary>\n<!-- <details> -->\nBody\n</details>",
    )).toBe(":::github-details{summary=\"Outer\"}\n<!-- <details> -->\nBody\n:::");
  });

  it.each([
    ["nested tags", "<details><summary>Outer</summary>\n<details><summary>Inner</summary>Body</details>\n</details>"],
    ["details attributes", "<details class=\"x\"><summary>Title</summary>Body</details>"],
    ["explicit open attribute value", "<details open=\"true\"><summary>Title</summary>Body</details>"],
    ["summary attributes", "<details><summary class=\"x\">Title</summary>Body</details>"],
    ["missing summary", "<details>Body</details>"],
    ["empty summary", "<details><summary> \t\n</summary>Body</details>"],
    ["empty HTML summary", "<details><summary><b></b><!-- ignored --></summary>Body</details>"],
    ["unclosed fence", "```html\n<details><summary>Code</summary>Body</details>"],
    ["inline prose prefix", "Text <details><summary>Title</summary>Body</details>"],
  ])("preserves the native unsupported %s range", (_name, source) => {
    expect(preprocessMarkdownHtmlDetails(source)).toBe(source);
  });

  it.each([
    ["<b>Title</b><br><span>A&nbsp;B &amp; &#65;</span><!-- skip -->", "Title A&nbsp;B &amp; &#65;"],
    ["A&nbsp;B &amp; &#65;", "A&nbsp;B &amp; &#65;"],
    ["one<div>two</div><p>three</p>four", "onetwothreefour"],
    ["A < B <em>Title</em>", "A < B Title"],
    ["<script>x < 5</script><style>.x { color:red }</style><b>Title</b>", "x < 5.x { color:red }Title"],
  ])("uses native raw HTML summary text for %s", (summary, expected) => {
    expect(preprocessMarkdownHtmlDetails(`<details><summary>${summary}</summary>Body</details>`))
      .toBe(`:::github-details{summary=${JSON.stringify(expected)}}\nBody\n:::`);
  });

  it("leaves other HTML tags unchanged around a supported details block", () => {
    const literal = "<u>under</u> <mark>mark</mark> x<sup>2</sup> H<sub>2</sub>O";
    expect(preprocessMarkdownHtmlDetails(
      `${literal}\n\n<details><summary>Title</summary>Body</details>`,
    )).toBe(`${literal}\n\n:::github-details{summary=\"Title\"}\nBody\n:::`);
  });

  it("keeps streamed details literal until the closing tag is complete", () => {
    const source = "<details open><summary>Title</summary>\n\nBody **bold**\n</details>";
    for (let length = 0; length < source.length; length += 1) {
      const prefix = source.slice(0, length);
      expect(preprocessMarkdownHtmlDetails(prefix)).toBe(prefix);
    }
    expect(preprocessMarkdownHtmlDetails(source))
      .toBe(":::github-details{summary=\"Title\" open=\"true\"}\nBody **bold**\n:::");
  });
});
