/**
 * mcp-token-sentinel — runnable demonstration
 * -------------------------------------------
 * This example creates a throwaway mock workspace, exercises all three
 * foundational tools against it, and prints the optimized token counts and a
 * structural outline to the console.
 *
 * Run it with:
 *
 *   npm run demo        # uses tsx
 *   # or
 *   npx tsx examples/demo.ts
 *
 * No global state is mutated: everything happens inside an OS temp directory
 * that is removed on exit.
 */

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import {
  runCalculateContextDelta,
  runExtractSymbolOutline,
  runOptimizeCodebaseContext,
  type DeltaResult,
  type OptimizeResult,
  type OutlineToolResult,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

/** A small, representative mock workspace. */
const MOCK_FILES: Readonly<Record<string, string>> = {
  "src/math.ts": [
    "// Arithmetic helpers used across the mock workspace.",
    "/**",
    " * Adds two numbers together.",
    " * @param a first operand",
    " * @param b second operand",
    " */",
    "export function add(a: number, b: number): number {",
    "    return a + b; // simple sum",
    "}",
    "",
    "",
    "export function multiply(a: number, b: number): number {",
    "    return a * b;",
    "}",
  ].join("\n"),
  "src/index.html": [
    "<!DOCTYPE html>",
    "<html>",
    "  <!-- page shell -->",
    "  <head><title>Demo</title></head>",
    "  <body>",
    "    <!-- main content -->",
    "    <h1>Hello</h1>",
    "  </body>",
    "</html>",
  ].join("\n"),
  "config/settings.yml": [
    "# Service configuration",
    "name: demo-service   # human readable name",
    "replicas: 3",
    "",
    "",
    "feature_flags:",
    "  beta: true   # enable beta paths",
  ].join("\n"),
  "src/service.py": [
    "import os",
    "from typing import Optional",
    "",
    "",
    "class Service:",
    "    \"\"\"A tiny mock service.\"\"\"",
    "",
    "    def __init__(self, name: str) -> None:",
    "        self.name = name",
    "",
    "    async def fetch(self, key: str) -> Optional[str]:",
    "        # look the key up in the environment",
    "        return os.environ.get(key)",
  ].join("\n"),
  "README.md": [
    "# Mock Project",
    "",
    "This is a mock README used purely for the demonstration.",
  ].join("\n"),
};

async function createMockWorkspace(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "token-sentinel-demo-"));
  for (const [relativePath, contents] of Object.entries(MOCK_FILES)) {
    const absolutePath = path.join(root, relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, contents, "utf8");
  }
  return root;
}

async function tryInitGitRepo(root: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["init", "-q"], { cwd: root });
    await execFileAsync("git", ["config", "user.email", "demo@example.com"], { cwd: root });
    await execFileAsync("git", ["config", "user.name", "Demo User"], { cwd: root });
    await execFileAsync("git", ["add", "."], { cwd: root });
    await execFileAsync("git", ["commit", "-q", "-m", "initial mock commit"], { cwd: root });

    // Introduce a change so the delta tool has something to report.
    const changed = path.join(root, "src/math.ts");
    const current = await fs.readFile(changed, "utf8");
    await fs.writeFile(
      changed,
      `${current}\n\nexport function subtract(a: number, b: number): number {\n    return a - b;\n}\n`,
      "utf8",
    );
    return true;
  } catch {
    return false;
  }
}

function printOptimizeReport(result: OptimizeResult): void {
  console.log("\n=== optimize_codebase_context ===");
  console.log(`Target directory : ${result.targetDirectory}`);
  console.log(`Files scanned    : ${result.scannedFiles}`);
  console.log(
    `Tokens (raw)     : ${result.totals.rawTokens}  ->  optimized: ${result.totals.optimizedTokens}`,
  );
  console.log(
    `Tokens saved     : ${result.totals.savedTokens} (${result.totals.savedPercent}% reduction)`,
  );
  console.log("\nPer-file token map:");
  for (const file of result.files) {
    console.log(
      `  ${file.path.padEnd(22)} ${String(file.rawTokens).padStart(5)} -> ` +
        `${String(file.optimizedTokens).padStart(5)} tokens ` +
        `(saved ${file.savedTokens}, ${file.savedPercent}%)`,
    );
  }
}

function printDeltaReport(result: DeltaResult): void {
  console.log("\n=== calculate_context_delta ===");
  console.log(`Repository       : ${result.repositoryDirectory}`);
  console.log(`Branch           : ${result.branch}`);
  console.log(`Changed files    : ${result.changedFiles}`);
  console.log(
    `Delta tokens     : ${result.totals.estimatedDeltaTokens} ` +
      `(+${result.totals.addedLines} / -${result.totals.deletedLines} lines)`,
  );
  console.log("\nChange matrix:");
  for (const entry of result.entries) {
    console.log(
      `  ${entry.path.padEnd(22)} ${entry.status.padEnd(10)} ` +
        `~${entry.estimatedDeltaTokens} tokens  fingerprint=${entry.fingerprint ?? "n/a"}`,
    );
  }
}

function printOutlineReport(result: OutlineToolResult): void {
  console.log("\n=== extract_symbol_outline ===");
  console.log(`Target directory : ${result.targetDirectory}`);
  console.log(
    `Symbols          : ${result.totalSymbols} across ${result.filesWithSymbols} file(s)`,
  );
  console.log(
    `Tokens (raw)     : ${result.totals.rawTokens}  ->  outline: ${result.totals.outlineTokens} ` +
      `(${result.totals.savedPercent}% reduction vs. full bodies)`,
  );
  console.log("\nStructural map:");
  for (const file of result.files) {
    console.log(`  ${file.path}  (${file.symbolCount} symbols)`);
    for (const symbol of file.symbols) {
      const label = symbol.name.length > 0 ? `${symbol.kind} ${symbol.name}` : symbol.kind;
      console.log(`     L${String(symbol.line).padStart(3)}  ${label.padEnd(20)} ${symbol.signature}`);
    }
  }
}

async function main(): Promise<void> {
  const workspace = await createMockWorkspace();
  console.log(`Created mock workspace at: ${workspace}`);

  try {
    const optimizeResult = await runOptimizeCodebaseContext({
      targetDirectory: workspace,
      maxFileSizeBytes: 1_000_000,
      maxFiles: 1000,
      includeExtensions: null,
      includeMinifiedPreview: false,
      previewCharLimit: 600,
    });
    printOptimizeReport(optimizeResult);

    const outlineResult = await runExtractSymbolOutline({
      targetDirectory: workspace,
      maxFileSizeBytes: 1_000_000,
      maxFiles: 1000,
      includeExtensions: null,
      maxSymbolsPerFile: 500,
    });
    printOutlineReport(outlineResult);

    const gitReady = await tryInitGitRepo(workspace);
    if (gitReady) {
      const deltaResult = await runCalculateContextDelta({
        repositoryDirectory: workspace,
        includeStaged: true,
        includeUntracked: true,
      });
      printDeltaReport(deltaResult);
    } else {
      console.log(
        "\n=== calculate_context_delta ===\nSkipped: git is not available on PATH.",
      );
    }
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
    console.log(`\nCleaned up mock workspace: ${workspace}`);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(`Demo failed: ${message}`);
  process.exitCode = 1;
});
