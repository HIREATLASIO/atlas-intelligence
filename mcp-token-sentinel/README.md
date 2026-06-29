# mcp-token-sentinel

> Production-grade [Model Context Protocol](https://modelcontextprotocol.io) server that protects the context quotas of terminal agents like **Claude Code**.

`mcp-token-sentinel` intercepts local repository scans, strips boilerplate, minifies text buffers, and produces hyper-efficient token maps — so an agent loads *signal*, not noise, into a finite context window.

---

## Table of contents

- [Why](#why)
- [Architecture overview](#architecture-overview)
- [Features matrix](#features-matrix)
- [Installation](#installation)
- [Configuration](#configuration)
- [Tools](#tools)
  - [`optimize_codebase_context`](#optimize_codebase_context)
  - [`calculate_context_delta`](#calculate_context_delta)
  - [`extract_symbol_outline`](#extract_symbol_outline)
- [Programmatic execution](#programmatic-execution)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

---

## Why

LLM coding agents pay for every token they read. A naive `read the whole repo`
strategy burns the context window on lockfiles, build artifacts, vendored code,
comments, and whitespace — leaving less room for actual reasoning.

`mcp-token-sentinel` sits between the agent and the filesystem and answers three
questions cheaply and deterministically:

1. **What is worth loading, and how small can it get?**
2. **What does the code's structure look like without reading every line?**
3. **What actually changed since I last looked?**

Every answer is returned as compact, structured JSON the agent can act on
without re-reading the underlying files.

---

## Architecture overview

```
┌──────────────────┐        stdio (JSON-RPC / MCP)        ┌────────────────────────┐
│  Terminal Agent  │  ───────────────────────────────▶   │   mcp-token-sentinel    │
│  (Claude Code)   │  ◀───────────────────────────────   │      MCP Server         │
└──────────────────┘        tool results (JSON)          └───────────┬────────────┘
                                                                       │
          ┌──────────────────┬──────────────────┼──────────────────┬──────────────────┐
          ▼                  ▼                  ▼                  ▼                  ▼
 ┌────────────────┐ ┌────────────────┐ ┌────────────────┐ ┌────────────────┐ ┌────────────────┐
 │  Ignore Matrix │ │  Minify Engine │ │ Outline Engine │ │  Git Delta     │ │ Token Estimator│
 │  dirs / files /│ │  language-aware│ │  symbol-level  │ │  Engine        │ │  blended BPE   │
 │  binary exts   │ │  comment strip │ │  skeletonizer  │ │  numstat+diff  │ │  heuristic     │
 └────────────────┘ └────────────────┘ └────────────────┘ └────────────────┘ └────────────────┘
```

The server is intentionally **dependency-light**: the only runtime dependency is
the official MCP SDK. The ignore matrix, language-aware minifier, symbol-outline
engine, token estimator, and git delta engine are all implemented in-process
with zero external services and no network access.

---

## Features matrix

| Capability                         | Description                                                                 | Tool                          |
| ---------------------------------- | --------------------------------------------------------------------------- | ----------------------------- |
| Strict ignore matrix               | Skips `node_modules`, build output, VCS dirs, lockfiles, and binary assets  | `optimize_codebase_context`   |
| Language-aware minification        | String-safe comment stripping for C-family, hash, CSS, and HTML languages   | `optimize_codebase_context`   |
| Deterministic token estimation     | Dependency-free blended BPE heuristic for raw vs. optimized buffers         | all                           |
| Content fingerprints               | SHA-256 short hashes so agents can cache and skip unchanged files           | all                           |
| Compressed structural summaries    | Per-file size, line, token, and savings metrics sorted by impact            | `optimize_codebase_context`   |
| Symbol-level outlines              | Heuristic code skeleton (imports, classes, functions, types) with line nums | `extract_symbol_outline`      |
| Comment-safe extraction            | Strips comments before scanning so commented-out code is never reported     | `extract_symbol_outline`      |
| Git working-tree delta             | Staged, unstaged, and untracked changes folded into one state matrix        | `calculate_context_delta`     |
| Redundant re-index prevention      | Per-file fingerprints + reindex hint to avoid re-tokenizing unchanged files | `calculate_context_delta`     |
| stdio transport                    | Clean JSON-RPC stream on stdout, diagnostics on stderr                      | server                        |

---

## Installation

### Requirements

- **Node.js >= 20**
- **git** on `PATH` (required for `calculate_context_delta`)

### From source

```bash
git clone https://github.com/hireatlasio/atlas-intelligence.git
cd atlas-intelligence/mcp-token-sentinel
npm install
npm run build
```

The compiled, executable entry point is emitted to `dist/index.js`.

---

## Configuration

Register the server with any MCP-compatible client. For **Claude Code**:

```bash
claude mcp add token-sentinel -- node /absolute/path/to/mcp-token-sentinel/dist/index.js
```

Or add it directly to your client's MCP configuration JSON:

```json
{
  "mcpServers": {
    "token-sentinel": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-token-sentinel/dist/index.js"]
    }
  }
}
```

The server communicates over **stdio** and requires no environment variables,
API keys, or network connectivity.

---

## Tools

### `optimize_codebase_context`

Scans a directory, filters it through the ignore matrix, minifies each text
buffer, and returns compressed structural summaries.

**Input**

| Field                    | Type       | Required | Default     | Description                                            |
| ------------------------ | ---------- | -------- | ----------- | ------------------------------------------------------ |
| `targetDirectory`        | `string`   | yes      | —           | Directory to scan (absolute or relative).              |
| `maxFileSizeBytes`       | `number`   | no       | `1000000`   | Skip files larger than this.                           |
| `maxFiles`               | `number`   | no       | `5000`      | Cap on the number of files scanned.                    |
| `includeExtensions`      | `string[]` | no       | all         | Allow-list of extensions, e.g. `[".ts", ".py"]`.       |
| `includeMinifiedPreview` | `boolean`  | no       | `false`     | Attach a truncated minified preview per file.          |
| `previewCharLimit`       | `number`   | no       | `600`       | Max preview characters when previews are enabled.      |

**Example result (abridged)**

```json
{
  "tool": "optimize_codebase_context",
  "targetDirectory": "/repo/src",
  "scannedFiles": 42,
  "skippedLargeFiles": 1,
  "skippedBinaryFiles": 3,
  "totals": {
    "sizeBytes": 184320,
    "rawTokens": 51200,
    "optimizedTokens": 33800,
    "savedTokens": 17400,
    "savedPercent": 34.0
  },
  "files": [
    {
      "path": "server/handlers.ts",
      "extension": ".ts",
      "language": "c-family",
      "sizeBytes": 8421,
      "lines": 210,
      "rawTokens": 2310,
      "optimizedTokens": 1490,
      "savedTokens": 820,
      "savedPercent": 35.5,
      "fingerprint": "9f1c2a7b5e0d"
    }
  ]
}
```

### `calculate_context_delta`

Inspects a git working tree and compiles a localized state matrix of changes so
an agent only re-indexes what moved.

**Input**

| Field                 | Type      | Required | Default | Description                          |
| --------------------- | --------- | -------- | ------- | ------------------------------------ |
| `repositoryDirectory` | `string`  | yes      | —       | Path to a git repository.            |
| `includeStaged`       | `boolean` | no       | `true`  | Include staged (index) changes.      |
| `includeUntracked`    | `boolean` | no       | `true`  | Include untracked files.             |

**Example result (abridged)**

```json
{
  "tool": "calculate_context_delta",
  "repositoryDirectory": "/repo",
  "branch": "main",
  "changedFiles": 2,
  "totals": {
    "addedLines": 58,
    "deletedLines": 12,
    "estimatedDeltaTokens": 640
  },
  "entries": [
    {
      "path": "src/index.ts",
      "status": "modified",
      "staged": false,
      "addedLines": 50,
      "deletedLines": 10,
      "estimatedDeltaTokens": 560,
      "fingerprint": "1a2b3c4d5e6f"
    }
  ],
  "reindexHint": "Re-index only files whose `fingerprint` differs from your cached value; unchanged files can reuse previously generated token maps."
}
```

### `extract_symbol_outline`

Scans a directory and returns a compact structural **outline** — the code
"skeleton" — of each file: imports plus class, interface, type, enum, struct,
trait, function, and exported-constant declarations, each with its line number.
Comments are stripped first (using the same string-safe strippers as the
minifier), so commented-out code is never mistaken for a real symbol. Load this
map instead of full file bodies to understand a codebase's shape at a fraction
of the token cost.

Recognition is heuristic and dependency-free: a single language-aware pass over
each buffer. C-family patterns cover the common forms across JS/TS, Go, Rust,
Java, C#, and C/C++; the hash pass covers Python, Ruby, and shell. Non-code
files (CSS, HTML, plain text) yield no symbols.

**Input**

| Field                | Type       | Required | Default     | Description                                                  |
| -------------------- | ---------- | -------- | ----------- | ------------------------------------------------------------ |
| `targetDirectory`    | `string`   | yes      | —           | Directory to scan (absolute or relative).                    |
| `maxFileSizeBytes`   | `number`   | no       | `1000000`   | Skip files larger than this.                                 |
| `maxFiles`           | `number`   | no       | `5000`      | Cap on the number of files scanned.                          |
| `includeExtensions`  | `string[]` | no       | all         | Allow-list of extensions, e.g. `[".ts", ".py"]`.             |
| `maxSymbolsPerFile`  | `number`   | no       | `500`       | Cap symbols per file; overflow is dropped and flagged.       |

**Example result (abridged)**

```json
{
  "tool": "extract_symbol_outline",
  "targetDirectory": "/repo/src",
  "scannedFiles": 42,
  "filesWithSymbols": 31,
  "totalSymbols": 187,
  "skippedLargeFiles": 0,
  "skippedBinaryFiles": 0,
  "totals": {
    "rawTokens": 51200,
    "outlineTokens": 9100,
    "savedTokens": 42100,
    "savedPercent": 82.2
  },
  "files": [
    {
      "path": "server/handlers.ts",
      "extension": ".ts",
      "language": "c-family",
      "symbolCount": 12,
      "rawTokens": 2310,
      "outlineTokens": 360,
      "savedPercent": 84.4,
      "truncated": false,
      "fingerprint": "9f1c2a7b5e0d",
      "symbols": [
        { "kind": "import", "name": "", "line": 1, "signature": "import { Router } from \"express\"" },
        { "kind": "class", "name": "HandlerRegistry", "line": 14, "signature": "export class HandlerRegistry" },
        { "kind": "function", "name": "register", "line": 28, "signature": "export function register(route: Route): void" }
      ]
    }
  ]
}
```

---

## Programmatic execution

You can also drive the server from your own MCP client using the official SDK:

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "node",
  args: ["/absolute/path/to/mcp-token-sentinel/dist/index.js"],
});

const client = new Client({ name: "demo-client", version: "1.0.0" });
await client.connect(transport);

// Discover tools.
const { tools } = await client.listTools();
console.log(tools.map((tool) => tool.name));

// Optimize a directory.
const optimized = await client.callTool({
  name: "optimize_codebase_context",
  arguments: { targetDirectory: "./src", includeExtensions: [".ts"] },
});
console.log(optimized.content);

// Extract a structural outline (the code skeleton).
const outline = await client.callTool({
  name: "extract_symbol_outline",
  arguments: { targetDirectory: "./src", includeExtensions: [".ts", ".py"] },
});
console.log(outline.content);

// Compute the working-tree delta.
const delta = await client.callTool({
  name: "calculate_context_delta",
  arguments: { repositoryDirectory: "." },
});
console.log(delta.content);

await client.close();
```

---

## Development

```bash
npm install        # install dependencies
npm run build      # compile TypeScript to dist/
npm run dev        # incremental watch build
npm run typecheck  # type-check without emitting
npm run rebuild    # clean + build
npm start          # run the compiled server over stdio
```

The codebase is compiled with `strict` TypeScript (plus `noUncheckedIndexedAccess`,
`exactOptionalPropertyTypes`, and friends) targeting ES2022 on Node 20.

---

## Contributing

Contributions are warmly welcomed — this project is built to be easy to extend.

1. **Fork** the repository and create a feature branch:
   `git checkout -b feature/my-improvement`.
2. **Install & build**: `npm install && npm run build`.
3. **Keep it strict**: code must pass `npm run typecheck` with zero errors and
   contain no placeholder logic.
4. **Match the style**: small, pure, well-named functions; diagnostics to
   stderr only; no new runtime dependencies without discussion.
5. **Document** any new tool in this README's features matrix and tools section.
6. **Commit** with a clear, conventional message and **open a pull request**
   describing the motivation and the change.

### Good first issues

- Add per-language minifiers for additional ecosystems.
- Add a configurable, project-local ignore file (`.sentinelignore`).
- Teach the outline engine additional declaration forms (decorators, nested
  methods, C/C++ free functions).

Please be respectful and constructive in all interactions. We aim for a friendly,
high-signal collaboration environment.

---

## License

[MIT](./LICENSE) © mcp-token-sentinel contributors
