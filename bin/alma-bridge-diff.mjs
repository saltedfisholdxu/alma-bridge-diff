#!/usr/bin/env node
/**
 * alma-bridge-diff
 *
 * Transparent local stdio JSON-RPC (NDJSON) bridge for Agent Client Protocol (ACP)
 * agents (Antigravity CLI, Cursor CLI, Gemini CLI, DeepSeek Harness, etc.).
 *
 * Normalizes ACP file write/edit notifications (`session/update` -> `tool_call` /
 * `tool_call_update`) into Alma's native `Write` / `Edit` tool schema so file
 * modifications appear in Alma's Artifact Sidebar "Changes" tab and diff stats.
 *
 * All other messages (text, reasoning, read/shell tools, permissions, handshake,
 * non-JSON lines) are forwarded byte-for-byte untouched.
 */

import { spawn } from "node:child_process";

const [, , targetCmd, ...targetArgs] = process.argv;
if (!targetCmd) {
  process.stderr.write("Usage: alma-bridge-diff.mjs <acp-command> [args...]\n");
  process.exit(2);
}

const child = spawn(targetCmd, targetArgs, {
  stdio: ["pipe", "pipe", "inherit"],
  env: process.env,
});

// Forward stdin -> child.stdin untouched
process.stdin.pipe(child.stdin);
child.stdin.on("error", () => {});

// Forward termination signals
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    try {
      child.kill(sig);
    } catch {}
  });
}

child.on("error", (err) => {
  process.stderr.write(`[alma-bridge-diff] Failed to spawn ${targetCmd}: ${err.message}\n`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});

// Per-toolCallId state for streaming updates & multi-edit fanout
const toolState = new Map();
// Buffered initial tool_call when kind === "edit" arrives before rawInput/diff
const pendingToolCalls = new Map();

function hasKeys(obj) {
  return obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).length > 0;
}

function pickString(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const k of keys) {
    if (typeof obj[k] === "string") return obj[k];
  }
  return undefined;
}

/**
 * Extract normalized Alma Write / Edit operations from an ACP tool update.
 * Returns null if this tool call is not a file write/edit.
 * Returns an array of { title: "Write" | "Edit", rawInput: {...} }.
 */
export function extractFileOps(update) {
  const input = update?.rawInput;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const filePath = pickString(input, ["file_path", "Path", "path", "filePath", "target_file"]);

    if (filePath) {
      // 1. Multi-edit (e.g. Antigravity edit_file with Edits: [{ Target, Replacement }])
      if (Array.isArray(input.Edits) && input.Edits.length > 0) {
        const ops = [];
        for (const e of input.Edits) {
          if (e && typeof e.Target === "string" && typeof e.Replacement === "string") {
            ops.push({
              title: "Edit",
              rawInput: {
                file_path: filePath,
                old_string: e.Target,
                new_string: e.Replacement,
                replace_all: true,
              },
            });
          }
        }
        if (ops.length > 0) return ops;
      }

      // 2. Single edit (Target/Replacement, old_string/new_string, old_str/new_str, oldText/newText)
      const oldStr = pickString(input, ["old_string", "Target", "old_str", "oldText", "search"]);
      const newStr = pickString(input, ["new_string", "Replacement", "new_str", "newText", "replace"]);
      if (oldStr !== undefined && newStr !== undefined) {
        const replaceAll =
          typeof input.replace_all === "boolean"
            ? input.replace_all
            : "Target" in input;
        return [
          {
            title: "Edit",
            rawInput: {
              file_path: filePath,
              old_string: oldStr,
              new_string: newStr,
              replace_all: replaceAll,
            },
          },
        ];
      }

      // 3. Full file write (Content / content / file_text / contents, excluding append mode)
      const content = pickString(input, ["content", "Content", "file_text", "contents", "new_content"]);
      if (content !== undefined && input.Append !== true && input.append !== true) {
        return [
          {
            title: "Write",
            rawInput: {
              file_path: filePath,
              content,
            },
          },
        ];
      }
    }
  }

  // 4. Fallback: ACP standard diff content blocks [{ type: "diff", path, oldText, newText }]
  if (Array.isArray(update?.content)) {
    const ops = [];
    for (const item of update.content) {
      if (item && item.type === "diff" && typeof item.path === "string" && typeof item.newText === "string") {
        if (typeof item.oldText === "string") {
          ops.push({
            title: "Edit",
            rawInput: {
              file_path: item.path,
              old_string: item.oldText,
              new_string: item.newText,
              replace_all: false,
            },
          });
        } else {
          ops.push({
            title: "Write",
            rawInput: {
              file_path: item.path,
              content: item.newText,
            },
          });
        }
      }
    }
    if (ops.length > 0) return ops;
  }

  return null;
}

function emitMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function emitLine(rawLine) {
  process.stdout.write(rawLine + "\n");
}

function cloneWithUpdate(msg, newUpdate) {
  return {
    ...msg,
    params: {
      ...msg.params,
      update: newUpdate,
    },
  };
}

function handleMessage(msg, rawLine) {
  if (!msg || msg.method !== "session/update" || !msg.params || !msg.params.update) {
    emitLine(rawLine);
    return;
  }

  const update = msg.params.update;
  const kind = update.sessionUpdate;
  if (kind !== "tool_call" && kind !== "tool_call_update") {
    emitLine(rawLine);
    return;
  }

  const id = update.toolCallId;
  if (!id) {
    emitLine(rawLine);
    return;
  }

  if (kind === "tool_call") {
    const ops = extractFileOps(update);
    if (ops) {
      if (ops.length === 1) {
        const op = ops[0];
        toolState.set(id, { kind: "single", title: op.title, rawInput: op.rawInput });
        emitMsg(
          cloneWithUpdate(msg, {
            ...update,
            title: op.title,
            rawInput: op.rawInput,
          })
        );
      } else {
        const items = ops.map((op, idx) => ({
          id: `${id}__e${idx}`,
          title: op.title,
          rawInput: op.rawInput,
        }));
        toolState.set(id, { kind: "fanout", items });
        for (const item of items) {
          emitMsg(
            cloneWithUpdate(msg, {
              ...update,
              toolCallId: item.id,
              title: item.title,
              rawInput: item.rawInput,
            })
          );
        }
      }
      return;
    }

    // Buffer edit-kind tool_call briefly when rawInput hasn't streamed in yet
    if (update.kind === "edit" && !hasKeys(update.rawInput)) {
      pendingToolCalls.set(id, { msg, rawLine });
      return;
    }

    emitLine(rawLine);
    return;
  }

  // kind === "tool_call_update"
  const pending = pendingToolCalls.get(id);
  const existing = toolState.get(id);
  const ops = extractFileOps(update);

  if (pending) {
    pendingToolCalls.delete(id);
    if (ops) {
      if (ops.length === 1) {
        const op = ops[0];
        toolState.set(id, { kind: "single", title: op.title, rawInput: op.rawInput });
        emitMsg(
          cloneWithUpdate(pending.msg, {
            ...pending.msg.params.update,
            title: op.title,
            rawInput: op.rawInput,
          })
        );
        emitMsg(
          cloneWithUpdate(msg, {
            ...update,
            title: op.title,
            rawInput: op.rawInput,
          })
        );
      } else {
        const items = ops.map((op, idx) => ({
          id: `${id}__e${idx}`,
          title: op.title,
          rawInput: op.rawInput,
        }));
        toolState.set(id, { kind: "fanout", items });
        for (const item of items) {
          emitMsg(
            cloneWithUpdate(pending.msg, {
              ...pending.msg.params.update,
              toolCallId: item.id,
              title: item.title,
              rawInput: item.rawInput,
            })
          );
          emitMsg(
            cloneWithUpdate(msg, {
              ...update,
              toolCallId: item.id,
              title: item.title,
              rawInput: item.rawInput,
            })
          );
        }
      }
      if (update.status === "completed" || update.status === "failed") {
        toolState.delete(id);
      }
      return;
    }
    emitLine(pending.rawLine);
  }

  if (existing) {
    if (existing.kind === "single") {
      const nextOp = ops && ops.length === 1 ? ops[0] : existing;
      if (ops && ops.length === 1) {
        toolState.set(id, { kind: "single", title: nextOp.title, rawInput: nextOp.rawInput });
      }
      const patched = {
        ...update,
        title: nextOp.title,
      };
      if ("rawInput" in update || ops) {
        patched.rawInput = nextOp.rawInput;
      }
      emitMsg(cloneWithUpdate(msg, patched));
    } else if (existing.kind === "fanout") {
      for (const item of existing.items) {
        const patched = {
          ...update,
          toolCallId: item.id,
          title: item.title,
        };
        if ("rawInput" in update) {
          patched.rawInput = item.rawInput;
        }
        emitMsg(cloneWithUpdate(msg, patched));
      }
    }
    if (update.status === "completed" || update.status === "failed") {
      toolState.delete(id);
    }
    return;
  }

  // Late-discovered file op on tool_call_update
  if (ops) {
    if (ops.length === 1) {
      const op = ops[0];
      if (update.status !== "completed" && update.status !== "failed") {
        toolState.set(id, { kind: "single", title: op.title, rawInput: op.rawInput });
      }
      emitMsg(
        cloneWithUpdate(msg, {
          ...update,
          title: op.title,
          rawInput: op.rawInput,
        })
      );
      return;
    }
    const items = ops.map((op, idx) => ({
      id: `${id}__e${idx}`,
      title: op.title,
      rawInput: op.rawInput,
    }));
    if (update.status !== "completed" && update.status !== "failed") {
      toolState.set(id, { kind: "fanout", items });
    }
    for (const item of items) {
      emitMsg(
        cloneWithUpdate(msg, {
          ...update,
          toolCallId: item.id,
          title: item.title,
          rawInput: item.rawInput,
        })
      );
    }
    return;
  }

  emitLine(rawLine);
}

let buffer = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      emitLine(line);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      emitLine(line);
      continue;
    }
    try {
      handleMessage(parsed, line);
    } catch {
      emitLine(line);
    }
  }
});

child.stdout.on("end", () => {
  if (buffer.length > 0) {
    const trimmed = buffer.trim();
    if (trimmed) {
      try {
        handleMessage(JSON.parse(trimmed), buffer);
      } catch {
        emitLine(buffer);
      }
    }
    buffer = "";
  }
});
