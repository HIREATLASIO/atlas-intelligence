#!/usr/bin/env node
/**
 * mcp-token-sentinel
 * -------------------
 * A production-grade Model Context Protocol (MCP) server that helps terminal
 * agents (such as Claude Code) preserve their context quota.
 *
 * It exposes two foundational tools:
 *
 *   1. optimize_codebase_context  - Scans a target directory, filters files
 *      using a strict internal ignore matrix, tokenizes text buffers, minifies
 *      boilerplate, and returns compressed structural file summaries.
 *
 *   2. calculate_context_delta    - Inspects the active git working tree,
 *      compiles a localized state matrix of changed files (with content
 *      fingerprints) so callers can avoid redundant token re-indexing.
 *
 * The server speaks MCP over stdio. All diagnostic logging is written to
 * stderr so it never corrupts the JSON-RPC stream on stdout.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs, type Dirent } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const SERVER_NAME = "mcp-token-sentinel";
export const SERVER_VERSION = "1.0.0";

/* -------------------------------------------------------------------------- */
/*  Ignore matrix                                                             */
/* -------------------------------------------------------------------------- */

/** Directory names that are never worth indexing. */
const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "bower_components",
  "vendor",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".vercel",
  ".netlify",
  ".gradle",
  ".idea",
  ".vscode",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
  ".terraform",
]);

/** Exact file names that carry no useful semantic context. */
const IGNORED_FILENAMES: ReadonlySet<string> = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "npm-shrinkwrap.json",
  "composer.lock",
  "Cargo.lock",
  "poetry.lock",
  "Gemfile.lock",
  ".DS_Store",
  "Thumbs.db",
]);

/** File extensions that are binary or otherwise non-textual. */
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".bmp",
  ".ico",
  ".webp",
  ".tiff",
  ".svg",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".7z",
  ".rar",
  ".jar",
  ".war",
  ".class",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".o",
  ".a",
  ".node",
  ".wasm",
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".db",
  ".sqlite",
  ".sqlite3",
  ".pyc",
  ".pdb",
  ".lockb",
]);

/* -------------------------------------------------------------------------- */
/*  Language categorization                                                   */
/* -------------------------------------------------------------------------- */

export type LanguageCategory = "c-family" | "css" | "hash" | "html" | "plain";

/** Extensions that use C-style `//` and block comments and string literals. */
const C_FAMILY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".cxx",
  ".hpp",
  ".hh",
  ".java",
  ".kt",
  ".kts",
  ".scala",
  ".go",
  ".rs",
  ".swift",
  ".cs",
  ".php",
  ".dart",
  ".proto",
  ".gradle",
  ".groovy",
]);

/** Extensions that use `#` line comments. */
const HASH_EXTENSIONS: ReadonlySet<string> = new Set([
  ".py",
  ".rb",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".pl",
  ".pm",
  ".r",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".env",
  ".tf",
  ".tfvars",
]);

/** Extensions that use CSS-style block comments only. */
const CSS_EXTENSIONS: ReadonlySet<string> = new Set([
  ".css",
  ".scss",
  ".sass",
  ".less",
]);

/** Extensions that use HTML/XML comments. */
const HTML_EXTENSIONS: ReadonlySet<string> = new Set([
  ".html",
  ".htm",
  ".xml",
  ".xhtml",
  ".vue",
  ".svelte",
]);

export function categorizeLanguage(extension: string): LanguageCategory {
  const ext = extension.toLowerCase();
  if (C_FAMILY_EXTENSIONS.has(ext)) {
    return "c-family";
  }
  if (CSS_EXTENSIONS.has(ext)) {
    return "css";
  }
  if (HASH_EXTENSIONS.has(ext)) {
    return "hash";
  }
  if (HTML_EXTENSIONS.has(ext)) {
    return "html";
  }
  return "plain";
}

/* -------------------------------------------------------------------------- */
/*  Token estimation                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Estimate the number of LLM tokens in a string.
 *
 * This is a deterministic, dependency-free approximation of byte-pair encoding
 * that blends a word/symbol-piece count with a characters-per-token heuristic.
 * The blend keeps the error low across both prose and source code, where a
 * pure chars/4 estimate tends to drift.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const pieces = text.match(/[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g);
  const pieceCount = pieces === null ? 0 : pieces.length;
  const charEstimate = Math.ceil(text.length / 4);
  const blended = pieceCount * 0.6 + charEstimate * 0.4;
  return Math.max(1, Math.round(blended));
}

/* -------------------------------------------------------------------------- */
/*  Minification / comment stripping                                          */
/* -------------------------------------------------------------------------- */

type CFamilyState = "code" | "line" | "block" | "single" | "double" | "template";

/**
 * Strip comments from C-family source while respecting single-quote,
 * double-quote, and template-literal string boundaries. Newlines inside block
 * comments are preserved so downstream line accounting stays stable.
 */
export function stripCFamilyComments(source: string, allowLineComments: boolean): string {
  let out = "";
  let state: CFamilyState = "code";
  let i = 0;
  const n = source.length;

  while (i < n) {
    const c = source.charAt(i);
    const next = source.charAt(i + 1);

    switch (state) {
      case "code":
        if (allowLineComments && c === "/" && next === "/") {
          state = "line";
          i += 2;
        } else if (c === "/" && next === "*") {
          state = "block";
          i += 2;
        } else if (c === "'") {
          out += c;
          state = "single";
          i += 1;
        } else if (c === '"') {
          out += c;
          state = "double";
          i += 1;
        } else if (c === "`") {
          out += c;
          state = "template";
          i += 1;
        } else {
          out += c;
          i += 1;
        }
        break;

      case "line":
        if (c === "\n") {
          out += c;
          state = "code";
        }
        i += 1;
        break;

      case "block":
        if (c === "*" && next === "/") {
          state = "code";
          i += 2;
        } else {
          if (c === "\n") {
            out += c;
          }
          i += 1;
        }
        break;

      case "single":
        out += c;
        if (c === "\\") {
          out += next;
          i += 2;
        } else {
          if (c === "'") {
            state = "code";
          }
          i += 1;
        }
        break;

      case "double":
        out += c;
        if (c === "\\") {
          out += next;
          i += 2;
        } else {
          if (c === '"') {
            state = "code";
          }
          i += 1;
        }
        break;

      case "template":
        out += c;
        if (c === "\\") {
          out += next;
          i += 2;
        } else {
          if (c === "`") {
            state = "code";
          }
          i += 1;
        }
        break;
    }
  }

  return out;
}

type HashState = "code" | "comment" | "single" | "double";

/** Strip `#` line comments while respecting quoted strings. */
export function stripHashComments(source: string): string {
  let out = "";
  let state: HashState = "code";
  let i = 0;
  const n = source.length;

  while (i < n) {
    const c = source.charAt(i);
    const next = source.charAt(i + 1);

    switch (state) {
      case "code":
        if (c === "#") {
          state = "comment";
          i += 1;
        } else if (c === "'") {
          out += c;
          state = "single";
          i += 1;
        } else if (c === '"') {
          out += c;
          state = "double";
          i += 1;
        } else {
          out += c;
          i += 1;
        }
        break;

      case "comment":
        if (c === "\n") {
          out += c;
          state = "code";
        }
        i += 1;
        break;

      case "single":
        out += c;
        if (c === "\\") {
          out += next;
          i += 2;
        } else {
          if (c === "'") {
            state = "code";
          }
          i += 1;
        }
        break;

      case "double":
        out += c;
        if (c === "\\") {
          out += next;
          i += 2;
        } else {
          if (c === '"') {
            state = "code";
          }
          i += 1;
        }
        break;
    }
  }

  return out;
}

/** Strip HTML/XML comments. */
export function stripHtmlComments(source: string): string {
  return source.replace(/<!--[\s\S]*?-->/g, "");
}

/** Collapse redundant whitespace and drop blank lines. */
export function collapseWhitespace(source: string): string {
  return source
    .split("\n")
    .map((line) => line.replace(/[\t ]+/g, " ").trimEnd().trimStart())
    .filter((line) => line.length > 0)
    .join("\n");
}

/** Produce a minified representation appropriate for the file's language. */
export function minify(source: string, category: LanguageCategory): string {
  switch (category) {
    case "c-family":
      return collapseWhitespace(stripCFamilyComments(source, true));
    case "css":
      return collapseWhitespace(stripCFamilyComments(source, false));
    case "hash":
      return collapseWhitespace(stripHashComments(source));
    case "html":
      return collapseWhitespace(stripHtmlComments(source));
    case "plain":
      return collapseWhitespace(source);
  }
}

/* -------------------------------------------------------------------------- */
/*  Filesystem helpers                                                        */
/* -------------------------------------------------------------------------- */

/** Heuristic binary sniff: a NUL byte in the leading window means binary. */
function isProbablyBinary(buffer: Buffer): boolean {
  const window = Math.min(buffer.length, 8000);
  for (let i = 0; i < window; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

function shortHash(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex").slice(0, 12);
}

interface CollectOptions {
  readonly maxFiles: number;
  readonly includeExtensions: ReadonlySet<string> | null;
}

/** Recursively collect candidate file paths, applying the ignore matrix. */
async function collectFiles(
  root: string,
  options: CollectOptions,
): Promise<string[]> {
  const results: string[] = [];
  const stack: string[] = [root];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      break;
    }

    let entries: Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      // Unreadable directory (permissions, race): skip it gracefully.
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);

      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) {
          stack.push(fullPath);
        }
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (IGNORED_FILENAMES.has(entry.name)) {
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) {
        continue;
      }
      if (options.includeExtensions !== null && !options.includeExtensions.has(ext)) {
        continue;
      }

      results.push(fullPath);
      if (results.length >= options.maxFiles) {
        return results;
      }
    }
  }

  return results;
}

/* -------------------------------------------------------------------------- */
/*  Tool: optimize_codebase_context                                          */
/* -------------------------------------------------------------------------- */

interface FileSummary {
  readonly path: string;
  readonly extension: string;
  readonly language: LanguageCategory;
  readonly sizeBytes: number;
  readonly lines: number;
  readonly rawTokens: number;
  readonly optimizedTokens: number;
  readonly savedTokens: number;
  readonly savedPercent: number;
  readonly fingerprint: string;
  readonly preview?: string;
}

export interface OptimizeResult {
  readonly tool: "optimize_codebase_context";
  readonly targetDirectory: string;
  readonly scannedFiles: number;
  readonly skippedLargeFiles: number;
  readonly skippedBinaryFiles: number;
  readonly totals: {
    readonly sizeBytes: number;
    readonly rawTokens: number;
    readonly optimizedTokens: number;
    readonly savedTokens: number;
    readonly savedPercent: number;
  };
  readonly files: readonly FileSummary[];
}

export interface OptimizeArgs {
  readonly targetDirectory: string;
  readonly maxFileSizeBytes: number;
  readonly maxFiles: number;
  readonly includeExtensions: ReadonlySet<string> | null;
  readonly includeMinifiedPreview: boolean;
  readonly previewCharLimit: number;
}

function roundPercent(part: number, whole: number): number {
  if (whole <= 0) {
    return 0;
  }
  return Math.round((part / whole) * 1000) / 10;
}

export async function runOptimizeCodebaseContext(
  args: OptimizeArgs,
): Promise<OptimizeResult> {
  const resolvedTarget = path.resolve(args.targetDirectory);

  let rootStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    rootStat = await fs.stat(resolvedTarget);
  } catch {
    throw new McpError(
      ErrorCode.InvalidParams,
      `targetDirectory does not exist: ${resolvedTarget}`,
    );
  }
  if (!rootStat.isDirectory()) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `targetDirectory is not a directory: ${resolvedTarget}`,
    );
  }

  const candidates = await collectFiles(resolvedTarget, {
    maxFiles: args.maxFiles,
    includeExtensions: args.includeExtensions,
  });

  const files: FileSummary[] = [];
  let skippedLargeFiles = 0;
  let skippedBinaryFiles = 0;
  let totalSize = 0;
  let totalRaw = 0;
  let totalOptimized = 0;

  for (const absolutePath of candidates) {
    let buffer: Buffer;
    try {
      const stat = await fs.stat(absolutePath);
      if (stat.size > args.maxFileSizeBytes) {
        skippedLargeFiles += 1;
        continue;
      }
      buffer = await fs.readFile(absolutePath);
    } catch {
      continue;
    }

    if (isProbablyBinary(buffer)) {
      skippedBinaryFiles += 1;
      continue;
    }

    const content = buffer.toString("utf8");
    const extension = path.extname(absolutePath).toLowerCase();
    const language = categorizeLanguage(extension);
    const optimized = minify(content, language);

    const rawTokens = estimateTokens(content);
    const optimizedTokens = estimateTokens(optimized);
    const savedTokens = Math.max(0, rawTokens - optimizedTokens);
    const lines = content.length === 0 ? 0 : content.split("\n").length;
    const relativePath = path.relative(resolvedTarget, absolutePath) || path.basename(absolutePath);

    const summary: FileSummary = {
      path: relativePath,
      extension: extension === "" ? "(none)" : extension,
      language,
      sizeBytes: buffer.length,
      lines,
      rawTokens,
      optimizedTokens,
      savedTokens,
      savedPercent: roundPercent(savedTokens, rawTokens),
      fingerprint: shortHash(buffer),
      ...(args.includeMinifiedPreview
        ? { preview: optimized.slice(0, args.previewCharLimit) }
        : {}),
    };

    files.push(summary);
    totalSize += buffer.length;
    totalRaw += rawTokens;
    totalOptimized += optimizedTokens;
  }

  files.sort((a, b) => b.savedTokens - a.savedTokens);

  const totalSaved = Math.max(0, totalRaw - totalOptimized);

  return {
    tool: "optimize_codebase_context",
    targetDirectory: resolvedTarget,
    scannedFiles: files.length,
    skippedLargeFiles,
    skippedBinaryFiles,
    totals: {
      sizeBytes: totalSize,
      rawTokens: totalRaw,
      optimizedTokens: totalOptimized,
      savedTokens: totalSaved,
      savedPercent: roundPercent(totalSaved, totalRaw),
    },
    files,
  };
}

/* -------------------------------------------------------------------------- */
/*  Tool: calculate_context_delta                                            */
/* -------------------------------------------------------------------------- */

type ChangeStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "type-changed"
  | "untracked"
  | "unknown";

interface DeltaEntry {
  path: string;
  status: ChangeStatus;
  staged: boolean;
  addedLines: number;
  deletedLines: number;
  estimatedDeltaTokens: number;
  fingerprint: string | null;
}

export interface DeltaResult {
  readonly tool: "calculate_context_delta";
  readonly repositoryDirectory: string;
  readonly branch: string;
  readonly changedFiles: number;
  readonly totals: {
    readonly addedLines: number;
    readonly deletedLines: number;
    readonly estimatedDeltaTokens: number;
  };
  readonly entries: readonly DeltaEntry[];
  readonly reindexHint: string;
}

export interface DeltaArgs {
  readonly repositoryDirectory: string;
  readonly includeStaged: boolean;
  readonly includeUntracked: boolean;
}

function mapStatusCode(code: string): ChangeStatus {
  const head = code.charAt(0).toUpperCase();
  switch (head) {
    case "M":
      return "modified";
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "T":
      return "type-changed";
    default:
      return "unknown";
  }
}

async function runGit(cwd: string, gitArgs: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", gitArgs, {
    cwd,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

/** Estimate tokens contributed by added lines in a unified diff. */
function estimateAddedTokensFromDiff(diff: string): number {
  let added = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added += line.slice(1) + "\n";
    }
  }
  return estimateTokens(added);
}

function ensureEntry(matrix: Map<string, DeltaEntry>, file: string): DeltaEntry {
  const existing = matrix.get(file);
  if (existing !== undefined) {
    return existing;
  }
  const created: DeltaEntry = {
    path: file,
    status: "unknown",
    staged: false,
    addedLines: 0,
    deletedLines: 0,
    estimatedDeltaTokens: 0,
    fingerprint: null,
  };
  matrix.set(file, created);
  return created;
}

export async function runCalculateContextDelta(args: DeltaArgs): Promise<DeltaResult> {
  const resolvedRepo = path.resolve(args.repositoryDirectory);

  try {
    const stat = await fs.stat(resolvedRepo);
    if (!stat.isDirectory()) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `repositoryDirectory is not a directory: ${resolvedRepo}`,
      );
    }
  } catch (error) {
    if (error instanceof McpError) {
      throw error;
    }
    throw new McpError(
      ErrorCode.InvalidParams,
      `repositoryDirectory does not exist: ${resolvedRepo}`,
    );
  }

  try {
    const inside = (await runGit(resolvedRepo, ["rev-parse", "--is-inside-work-tree"])).trim();
    if (inside !== "true") {
      throw new McpError(ErrorCode.InvalidParams, `Not a git work tree: ${resolvedRepo}`);
    }
  } catch (error) {
    if (error instanceof McpError) {
      throw error;
    }
    throw new McpError(
      ErrorCode.InvalidParams,
      `Unable to inspect git repository at ${resolvedRepo}. Is git installed and is this a repository?`,
    );
  }

  let branch = "(unknown)";
  try {
    branch = (await runGit(resolvedRepo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() || "(detached)";
  } catch {
    branch = "(unknown)";
  }

  const matrix = new Map<string, DeltaEntry>();

  // Numstat for unstaged changes.
  const numstatUnstaged = await runGit(resolvedRepo, ["diff", "--numstat"]);
  applyNumstat(matrix, numstatUnstaged, false);

  // Name-status for unstaged changes.
  const nameStatusUnstaged = await runGit(resolvedRepo, ["diff", "--name-status"]);
  applyNameStatus(matrix, nameStatusUnstaged, false);

  if (args.includeStaged) {
    const numstatStaged = await runGit(resolvedRepo, ["diff", "--cached", "--numstat"]);
    applyNumstat(matrix, numstatStaged, true);
    const nameStatusStaged = await runGit(resolvedRepo, ["diff", "--cached", "--name-status"]);
    applyNameStatus(matrix, nameStatusStaged, true);
  }

  // Token-accurate estimate of additions from the actual diff text.
  const unstagedDiff = await runGit(resolvedRepo, ["diff", "--unified=0"]);
  distributeDiffTokens(matrix, resolvedRepo, unstagedDiff);
  if (args.includeStaged) {
    const stagedDiff = await runGit(resolvedRepo, ["diff", "--cached", "--unified=0"]);
    distributeDiffTokens(matrix, resolvedRepo, stagedDiff);
  }

  if (args.includeUntracked) {
    const untracked = await runGit(resolvedRepo, [
      "ls-files",
      "--others",
      "--exclude-standard",
    ]);
    for (const raw of untracked.split("\n")) {
      const file = raw.trim();
      if (file.length === 0) {
        continue;
      }
      const entry = ensureEntry(matrix, file);
      entry.status = "untracked";
    }
  }

  // Compute content fingerprints for files that still exist in the work tree.
  for (const entry of matrix.values()) {
    if (entry.status === "deleted") {
      continue;
    }
    try {
      const buffer = await fs.readFile(path.join(resolvedRepo, entry.path));
      entry.fingerprint = shortHash(buffer);
      if (entry.status === "untracked") {
        entry.addedLines = buffer.toString("utf8").split("\n").length;
        entry.estimatedDeltaTokens = estimateTokens(buffer.toString("utf8"));
      }
    } catch {
      entry.fingerprint = null;
    }
  }

  const entries = Array.from(matrix.values()).sort(
    (a, b) => b.estimatedDeltaTokens - a.estimatedDeltaTokens,
  );

  let totalAdded = 0;
  let totalDeleted = 0;
  let totalDeltaTokens = 0;
  for (const entry of entries) {
    totalAdded += entry.addedLines;
    totalDeleted += entry.deletedLines;
    totalDeltaTokens += entry.estimatedDeltaTokens;
  }

  return {
    tool: "calculate_context_delta",
    repositoryDirectory: resolvedRepo,
    branch,
    changedFiles: entries.length,
    totals: {
      addedLines: totalAdded,
      deletedLines: totalDeleted,
      estimatedDeltaTokens: totalDeltaTokens,
    },
    entries,
    reindexHint:
      "Re-index only files whose `fingerprint` differs from your cached value; " +
      "unchanged files can reuse previously generated token maps.",
  };
}

function applyNumstat(
  matrix: Map<string, DeltaEntry>,
  numstat: string,
  staged: boolean,
): void {
  for (const line of numstat.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 3) {
      continue;
    }
    const addedRaw = parts[0] ?? "0";
    const deletedRaw = parts[1] ?? "0";
    const file = (parts[parts.length - 1] ?? "").trim();
    if (file.length === 0) {
      continue;
    }
    const entry = ensureEntry(matrix, file);
    const added = addedRaw === "-" ? 0 : Number.parseInt(addedRaw, 10);
    const deleted = deletedRaw === "-" ? 0 : Number.parseInt(deletedRaw, 10);
    entry.addedLines += Number.isNaN(added) ? 0 : added;
    entry.deletedLines += Number.isNaN(deleted) ? 0 : deleted;
    if (staged) {
      entry.staged = true;
    }
  }
}

function applyNameStatus(
  matrix: Map<string, DeltaEntry>,
  nameStatus: string,
  staged: boolean,
): void {
  for (const line of nameStatus.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    const parts = line.split("\t");
    const code = parts[0] ?? "";
    // For renames/copies the final column is the new path.
    const file = (parts[parts.length - 1] ?? "").trim();
    if (file.length === 0) {
      continue;
    }
    const entry = ensureEntry(matrix, file);
    entry.status = mapStatusCode(code);
    if (staged) {
      entry.staged = true;
    }
  }
}

function distributeDiffTokens(
  matrix: Map<string, DeltaEntry>,
  _repoRoot: string,
  diff: string,
): void {
  if (diff.trim().length === 0) {
    return;
  }
  const sections = diff.split(/^diff --git /m);
  for (const section of sections) {
    if (section.trim().length === 0) {
      continue;
    }
    const match = section.match(/\+\+\+ b\/(.+)/);
    if (match === null || match[1] === undefined) {
      continue;
    }
    const file = match[1].trim();
    if (file.length === 0 || file === "/dev/null") {
      continue;
    }
    const entry = ensureEntry(matrix, file);
    entry.estimatedDeltaTokens += estimateAddedTokensFromDiff(section);
  }
}

/* -------------------------------------------------------------------------- */
/*  Argument parsing                                                          */
/* -------------------------------------------------------------------------- */

type RawArgs = Record<string, unknown>;

function asRecord(value: unknown): RawArgs {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as RawArgs;
}

function requireString(args: RawArgs, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Missing or invalid required string argument: "${key}"`,
    );
  }
  return value;
}

function optionalNumber(args: RawArgs, key: string, fallback: number): number {
  const value = args[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Argument "${key}" must be a positive finite number`,
    );
  }
  return value;
}

function optionalBoolean(args: RawArgs, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw new McpError(ErrorCode.InvalidParams, `Argument "${key}" must be a boolean`);
  }
  return value;
}

function optionalExtensionSet(args: RawArgs, key: string): ReadonlySet<string> | null {
  const value = args[key];
  if (value === undefined) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Argument "${key}" must be an array of extension strings`,
    );
  }
  const set = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Argument "${key}" must contain only strings`,
      );
    }
    const normalized = item.startsWith(".") ? item.toLowerCase() : `.${item.toLowerCase()}`;
    set.add(normalized);
  }
  return set;
}

/* -------------------------------------------------------------------------- */
/*  Tool definitions                                                          */
/* -------------------------------------------------------------------------- */

export const TOOLS: readonly Tool[] = [
  {
    name: "optimize_codebase_context",
    description:
      "Scan a local directory, filter files through a strict ignore matrix, " +
      "minify boilerplate, and return compressed structural file summaries with " +
      "raw vs. optimized token counts and content fingerprints. Use this to " +
      "decide which files are worth loading into a limited context window.",
    inputSchema: {
      type: "object",
      properties: {
        targetDirectory: {
          type: "string",
          description: "Absolute or relative path to the directory to scan.",
        },
        maxFileSizeBytes: {
          type: "number",
          description: "Skip files larger than this many bytes. Default 1000000.",
        },
        maxFiles: {
          type: "number",
          description: "Maximum number of files to include. Default 5000.",
        },
        includeExtensions: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional allow-list of file extensions (e.g. [\".ts\", \".py\"]). " +
            "When omitted, all non-binary, non-ignored files are scanned.",
        },
        includeMinifiedPreview: {
          type: "boolean",
          description: "Include a truncated minified preview per file. Default false.",
        },
        previewCharLimit: {
          type: "number",
          description: "Maximum characters per preview when enabled. Default 600.",
        },
      },
      required: ["targetDirectory"],
      additionalProperties: false,
    },
  },
  {
    name: "calculate_context_delta",
    description:
      "Inspect a git repository's working tree and compile a localized state " +
      "matrix of changed files (status, added/deleted lines, estimated delta " +
      "tokens, and content fingerprints). Use this to re-index only what changed " +
      "and avoid redundant token re-indexing of unchanged files.",
    inputSchema: {
      type: "object",
      properties: {
        repositoryDirectory: {
          type: "string",
          description: "Absolute or relative path to a git repository.",
        },
        includeStaged: {
          type: "boolean",
          description: "Include staged (index) changes. Default true.",
        },
        includeUntracked: {
          type: "boolean",
          description: "Include untracked files. Default true.",
        },
      },
      required: ["repositoryDirectory"],
      additionalProperties: false,
    },
  },
];

/* -------------------------------------------------------------------------- */
/*  Server wiring                                                             */
/* -------------------------------------------------------------------------- */

function jsonResult(payload: unknown, header: string): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: `${header}\n\n${JSON.stringify(payload, null, 2)}`,
      },
    ],
  };
}

function errorResult(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

/**
 * Build a fully wired MCP server instance with both tool handlers registered.
 * Exported so tests and embedders can construct the server without starting a
 * stdio transport.
 */
export function createServer(): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name } = request.params;
    const args = asRecord(request.params.arguments);

    try {
      if (name === "optimize_codebase_context") {
        const parsed: OptimizeArgs = {
          targetDirectory: requireString(args, "targetDirectory"),
          maxFileSizeBytes: optionalNumber(args, "maxFileSizeBytes", 1_000_000),
          maxFiles: Math.floor(optionalNumber(args, "maxFiles", 5000)),
          includeExtensions: optionalExtensionSet(args, "includeExtensions"),
          includeMinifiedPreview: optionalBoolean(args, "includeMinifiedPreview", false),
          previewCharLimit: Math.floor(optionalNumber(args, "previewCharLimit", 600)),
        };
        const result = await runOptimizeCodebaseContext(parsed);
        const header =
          `Scanned ${result.scannedFiles} file(s) in ${result.targetDirectory}. ` +
          `Estimated ${result.totals.savedTokens} tokens saved ` +
          `(${result.totals.savedPercent}% reduction).`;
        return jsonResult(result, header);
      }

      if (name === "calculate_context_delta") {
        const parsed: DeltaArgs = {
          repositoryDirectory: requireString(args, "repositoryDirectory"),
          includeStaged: optionalBoolean(args, "includeStaged", true),
          includeUntracked: optionalBoolean(args, "includeUntracked", true),
        };
        const result = await runCalculateContextDelta(parsed);
        const header =
          `Detected ${result.changedFiles} changed file(s) on branch ` +
          `${result.branch}. Estimated ${result.totals.estimatedDeltaTokens} ` +
          `delta tokens.`;
        return jsonResult(result, header);
      }

      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    } catch (error) {
      if (error instanceof McpError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      return errorResult(`Tool "${name}" failed: ${message}`);
    }
  });

  return server;
}

/** Start the server over stdio. */
export async function main(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`${SERVER_NAME} v${SERVER_VERSION} running on stdio\n`);
}

/**
 * Only auto-start when executed directly as the program entry point. When this
 * module is imported (by tests or the example client) the server is not started.
 */
const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`Fatal error starting ${SERVER_NAME}: ${message}\n`);
    process.exitCode = 1;
  });
}
