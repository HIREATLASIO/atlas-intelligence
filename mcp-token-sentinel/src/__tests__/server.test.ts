import { describe, it, expect } from "vitest";

import {
  SERVER_NAME,
  SERVER_VERSION,
  TOOLS,
  categorizeLanguage,
  collapseWhitespace,
  createServer,
  estimateTokens,
  minify,
  stripCFamilyComments,
  stripHtmlComments,
  type LanguageCategory,
} from "../index.js";

describe("server initialization", () => {
  it("exposes the correct name and version constants", () => {
    expect(SERVER_NAME).toBe("mcp-token-sentinel");
    expect(SERVER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("constructs a server instance and advertises tool capabilities", () => {
    const server = createServer();
    expect(server).toBeDefined();
    // The factory must register the request handlers without throwing.
    expect(typeof server.connect).toBe("function");
    expect(typeof server.setRequestHandler).toBe("function");
  });

  it("registers exactly the two foundational tools", () => {
    const names = TOOLS.map((tool) => tool.name);
    expect(names).toContain("optimize_codebase_context");
    expect(names).toContain("calculate_context_delta");
    expect(names).toHaveLength(2);
  });

  it("declares a valid input schema for every tool", () => {
    for (const tool of TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.description).toBe("string");
      expect((tool.description ?? "").length).toBeGreaterThan(0);
    }
  });
});

describe("comment stripping", () => {
  it("removes C-family line and block comments", () => {
    const source = [
      "const x = 1; // inline comment",
      "/* a block",
      "   comment */",
      "function add(a, b) { return a + b; }",
    ].join("\n");

    const stripped = stripCFamilyComments(source, true);

    expect(stripped).not.toContain("inline comment");
    expect(stripped).not.toContain("a block");
    expect(stripped).toContain("const x = 1;");
    expect(stripped).toContain("return a + b;");
  });

  it("preserves comment-like sequences inside string literals", () => {
    const source = 'const url = "https://example.com"; // trailing';
    const stripped = stripCFamilyComments(source, true);

    expect(stripped).toContain('"https://example.com"');
    expect(stripped).not.toContain("trailing");
  });

  it("preserves comment-like sequences inside template literals", () => {
    const source = "const t = `a // b /* c */ d`; // gone";
    const stripped = stripCFamilyComments(source, true);

    expect(stripped).toContain("`a // b /* c */ d`");
    expect(stripped).not.toContain("gone");
  });

  it("removes HTML comments while keeping markup", () => {
    const source = [
      "<div>",
      "  <!-- hidden note -->",
      "  <span>visible</span>",
      "</div>",
    ].join("\n");

    const stripped = stripHtmlComments(source);

    expect(stripped).not.toContain("hidden note");
    expect(stripped).toContain("<span>visible</span>");
    expect(stripped).toContain("<div>");
  });

  it("minifies a full C-family buffer via the language router", () => {
    const category: LanguageCategory = categorizeLanguage(".ts");
    expect(category).toBe("c-family");

    const source = [
      "// header",
      "export const value = 42;",
      "",
      "",
      "/* multi",
      "   line */",
      "export function noop(): void {}",
    ].join("\n");

    const minified = minify(source, category);

    expect(minified).not.toContain("header");
    expect(minified).not.toContain("multi");
    expect(minified).toContain("export const value = 42;");
    // Blank lines collapsed.
    expect(minified.includes("\n\n")).toBe(false);
  });
});

describe("token estimation", () => {
  it("returns zero for an empty string and a positive count otherwise", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("hello")).toBeGreaterThan(0);
  });

  it("is deterministic for identical inputs", () => {
    const text = "function compute(value) { return value * 2; }";
    expect(estimateTokens(text)).toBe(estimateTokens(text));
  });

  it("does not inflate the count for runs of insignificant whitespace", () => {
    const tight = "const answer = 42;";
    const loose = "const     answer    =     42;";

    const tightTokens = estimateTokens(tight);
    const looseTokens = estimateTokens(loose);

    // Extra spaces add only characters, never new word/symbol pieces, so the
    // blended estimate must stay close rather than scaling with whitespace.
    expect(looseTokens).toBeGreaterThanOrEqual(tightTokens);
    expect(looseTokens - tightTokens).toBeLessThanOrEqual(3);
  });

  it("collapses whitespace so minified text estimates fewer tokens", () => {
    const padded = "let   a   =   1   ;\n\n\n   let   b   =   2   ;";
    const collapsed = collapseWhitespace(padded);

    expect(estimateTokens(collapsed)).toBeLessThan(estimateTokens(padded));
    expect(collapsed.includes("\n\n")).toBe(false);
  });

  it("scales monotonically with real content length", () => {
    const small = "a = 1";
    const large = small.repeat(50);
    expect(estimateTokens(large)).toBeGreaterThan(estimateTokens(small));
  });
});
