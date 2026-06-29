import { describe, it, expect } from "vitest";

import {
  SERVER_NAME,
  SERVER_VERSION,
  TOOLS,
  categorizeLanguage,
  collapseWhitespace,
  createServer,
  estimateTokens,
  extractOutline,
  minify,
  stripCFamilyComments,
  stripHtmlComments,
  type LanguageCategory,
  type OutlineSymbol,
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

  it("registers exactly the three foundational tools", () => {
    const names = TOOLS.map((tool) => tool.name);
    expect(names).toContain("optimize_codebase_context");
    expect(names).toContain("calculate_context_delta");
    expect(names).toContain("extract_symbol_outline");
    expect(names).toHaveLength(3);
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

describe("symbol outline extraction", () => {
  const byName = (symbols: readonly OutlineSymbol[], name: string): OutlineSymbol | undefined =>
    symbols.find((s) => s.name === name);

  it("extracts TypeScript/JS declarations with accurate line numbers", () => {
    const source = [
      'import { readFile } from "node:fs";', // line 1
      "", // 2
      "export interface Config {", // 3
      "  debug: boolean;", // 4
      "}", // 5
      "", // 6
      "export type Handler = (c: Config) => void;", // 7
      "", // 8
      "export class Engine {", // 9
      "  run() {}", // 10
      "}", // 11
      "", // 12
      "export function boot(): void {}", // 13
      "", // 14
      "export const VERSION = 3;", // 15
    ].join("\n");

    const symbols = extractOutline(source, "c-family");
    const kinds = symbols.map((s) => `${s.kind}:${s.name}`);

    expect(kinds).toEqual([
      "import:",
      "interface:Config",
      "type:Handler",
      "class:Engine",
      "function:boot",
      "constant:VERSION",
    ]);
    expect(byName(symbols, "Engine")?.line).toBe(9);
    expect(byName(symbols, "VERSION")?.line).toBe(15);
  });

  it("never reports declarations that live inside comments", () => {
    const source = [
      "// export function ghost() {}",
      "/* class Phantom {} */",
      "export function real() {}",
    ].join("\n");

    const symbols = extractOutline(source, "c-family");

    expect(symbols).toHaveLength(1);
    expect(symbols[0]?.name).toBe("real");
    expect(symbols[0]?.line).toBe(3);
  });

  it("recognizes Go, Rust, and Java forms within the c-family pass", () => {
    const go = extractOutline("func (s *Server) Start() error {", "c-family");
    expect(go[0]).toMatchObject({ kind: "function", name: "Start" });

    const rust = extractOutline("pub async fn handle(req: Req) -> Resp {", "c-family");
    expect(rust[0]).toMatchObject({ kind: "function", name: "handle" });

    const rustStruct = extractOutline("pub struct Router {", "c-family");
    expect(rustStruct[0]).toMatchObject({ kind: "struct", name: "Router" });

    const java = extractOutline("public abstract class AbstractBase {", "c-family");
    expect(java[0]).toMatchObject({ kind: "class", name: "AbstractBase" });
  });

  it("extracts Python imports, classes, and (async) functions via the hash pass", () => {
    const source = [
      "import os",
      "from typing import List",
      "",
      "class Widget:",
      "    def render(self):",
      "        pass",
      "",
      "async def fetch(url):",
      "    return url",
    ].join("\n");

    const symbols = extractOutline(source, "hash");
    const kinds = symbols.map((s) => `${s.kind}:${s.name}`);

    expect(kinds).toEqual([
      "import:",
      "import:",
      "class:Widget",
      "function:render",
      "function:fetch",
    ]);
  });

  it("normalizes signatures: collapses whitespace and drops the trailing brace", () => {
    const symbols = extractOutline("export   function    spaced(  a ,  b ) {", "c-family");
    expect(symbols[0]?.signature).toBe("export function spaced( a , b )");
  });

  it("returns no symbols for non-code categories", () => {
    expect(extractOutline("body { color: red; }", "css")).toEqual([]);
    expect(extractOutline("<div>function notCode() {}</div>", "html")).toEqual([]);
    expect(extractOutline("just some prose about a class of problems", "plain")).toEqual([]);
  });

  it("returns an empty outline for an empty buffer", () => {
    expect(extractOutline("", "c-family")).toEqual([]);
    expect(extractOutline("", "hash")).toEqual([]);
  });
});
