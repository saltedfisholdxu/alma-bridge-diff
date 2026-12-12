# alma-bridge-diff

[English](./README.md) | [简体中文](./README.zh-CN.md)

A lightweight, zero-dependency local stdio bridge that normalizes **Agent Client Protocol (ACP)** file edit/write events so **Alma's "Changes" tab and thread diff stats** work out of the box with ACP providers (Antigravity CLI, Cursor CLI, Gemini CLI, DeepSeek Harness, etc.).

---

## Why This Exists

When running an ACP provider inside Alma, files modified by the agent often do **not** show up in the right-hand **Changes** tab (`No file changes / Files modified by AI will appear here`), even though the workspace clearly has uncommitted edits.

**Root cause:**

- Alma's Changes tab (`/api/threads/:threadId/file-writes` & `/diff-stats`) only queries message parts matching `tool-Write` (`{ file_path, content }`) and `tool-Edit` (`{ file_path, old_string, new_string }`).
- ACP agents report tool calls using their own display titles and input schemas (for example, `title: "File src/main.rs"` with `{ Path, Target, Replacement }` or `{ Path, Edits: [...] }`, or ACP `diff` content blocks).
- Modifying `Alma.app` directly breaks macOS code signing and gets overwritten on every app update.

`alma-bridge-diff` sits transparently on local stdio between Alma and your ACP CLI, translating file-modification events into Alma's native `Write` / `Edit` schema without touching `Alma.app` or any ACP binary.

---

## What It Does

```text
Alma  <── stdio (NDJSON) ──>  alma-bridge-diff  <── stdio (NDJSON) ──>  ACP CLI (agy / cursor-agent / gemini / dsh)
                                     │
                 Normalizes file Write / Edit / multi-Edit / ACP diff
                 Passes all other events through byte-for-byte untouched
```

- **Full file writes** (`Path` + `Content`, or generic `path` + `content`, excluding append mode) → `title: "Write"` + `{ file_path, content }`
- **Single edits** (`Target`/`Replacement`, `old_string`/`new_string`, `old_str`/`new_str`, `oldText`/`newText`) → `title: "Edit"` + `{ file_path, old_string, new_string, replace_all }`
- **Multi-edit batches** (`Edits: [{ Target, Replacement }, ...]`) → fans out into individual `Edit` calls (`toolCallId__e0`, `toolCallId__e1`, …) and mirrors completion status to each, so every hunk is tracked in Alma's Changes tab
- **Streaming & standard ACP `diff` blocks** → buffers empty `kind: "edit"` `tool_call` frames until `tool_call_update` brings `rawInput` or `{ type: "diff", path, oldText, newText }`
- **Fail-safe passthrough** → read/shell tools, text/reasoning chunks, handshakes, and even malformed lines are forwarded untouched

---

## One-Click Install

Make sure **Alma is running**, then run:

```bash
curl -fsSL https://raw.githubusercontent.com/saltedfisholdxu/alma-bridge-diff/main/install.sh | bash
```

Or clone and run locally (supports `--dry-run`):

```bash
git clone https://github.com/saltedfisholdxu/alma-bridge-diff.git
cd alma-bridge-diff
./install.sh --dry-run   # preview what will be wrapped
./install.sh             # install and wrap all ACP providers in Alma
```

What `install.sh` does:

1. Installs `alma-bridge-diff.mjs` to `~/.local/bin/alma-bridge-diff.mjs`.
2. Queries Alma's local API (`http://127.0.0.1:23001/api/providers`) for all `type === "acp"` providers.
3. Saves your original `acpCommand` values to `~/.config/alma-bridge-diff/backup.json`.
4. Generates a tiny shim `~/.local/bin/alma-bridge-diff-wrap-<providerId>` that wraps your existing command (preserving any proxy wrapper scripts you already have) and updates the provider via Alma's API.

> **Note:** Restart Alma (or open a new thread) so fresh ACP subprocesses pick up the bridge. Historical messages already saved in SQLite will remain in their original format (viewable in the **Commit** tab).

---

## One-Click Uninstall

Restores every provider's original `acpCommand` from `~/.config/alma-bridge-diff/backup.json` and removes all installed shims:

```bash
curl -fsSL https://raw.githubusercontent.com/saltedfisholdxu/alma-bridge-diff/main/uninstall.sh | bash
```

---

## Manual Usage

You can also invoke the bridge directly inside any custom ACP wrapper script:

```sh
#!/bin/sh
NODE_BIN="/Applications/Alma.app/Contents/Resources/alma-server/runtime/node"
[ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"
exec "$NODE_BIN" "$HOME/.local/bin/alma-bridge-diff.mjs" /path/to/your-acp-cli "$@"
```

---

## Testing

Requires Node.js >= 18 (or Alma's bundled Node runtime):

```bash
node --test test/*.test.mjs
```

---

## Privacy & Terms of Service

- **100% local**: only inspects and rewrites local `stdout` JSON-RPC frames between your ACP CLI and Alma's UI.
- **Zero network / auth / binary tampering**: never intercepts HTTP traffic, never reads or modifies OAuth tokens/API keys, never modifies `Alma.app` or any ACP CLI binary, and never bypasses quotas or rate limits.

---

## License

[Apache-2.0](./LICENSE)
