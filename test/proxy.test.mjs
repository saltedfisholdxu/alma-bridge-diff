import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const proxyScript = path.resolve(__dirname, "../bin/alma-bridge-diff.mjs");

function runProxy(lines) {
  const input = lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n";
  const res = spawnSync(process.execPath, [proxyScript, "cat"], {
    input,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `Proxy exited with ${res.status}: ${res.stderr}`);
  return res.stdout
    .trimEnd()
    .split("\n")
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return line;
      }
    });
}

test("passes non-edit tool calls and non-JSON lines through untouched", () => {
  const readMsg = {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-read",
        title: "File src/main.rs",
        kind: "read",
        rawInput: { Path: "/repo/src/main.rs" },
      },
    },
  };
  const out = runProxy(["not-json-passthrough", readMsg]);
  assert.equal(out[0], "not-json-passthrough");
  assert.deepEqual(out[1], readMsg);
});

test("normalizes write_file (Path + Content) to Write and skips Append: true", () => {
  const out = runProxy([
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-write",
          title: "File src/new.ts",
          kind: "edit",
          rawInput: { Path: "/repo/src/new.ts", Content: "export const x = 1;\n", Overwrite: true },
        },
      },
    },
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-write",
          status: "completed",
        },
      },
    },
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-append",
          title: "File notes.txt",
          kind: "edit",
          rawInput: { Path: "/repo/notes.txt", Content: "extra line\n", Append: true },
        },
      },
    },
  ]);

  assert.equal(out[0].params.update.title, "Write");
  assert.deepEqual(out[0].params.update.rawInput, {
    file_path: "/repo/src/new.ts",
    content: "export const x = 1;\n",
  });
  assert.equal(out[1].params.update.title, "Write");
  assert.equal(out[1].params.update.status, "completed");
  // Append mode must pass through untouched
  assert.equal(out[2].params.update.title, "File notes.txt");
});

test("normalizes single edit_file (Target + Replacement) to Edit", () => {
  const out = runProxy([
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-edit",
          title: "File src/a.rs",
          kind: "edit",
          rawInput: { Path: "/repo/src/a.rs", Target: "old_fn()", Replacement: "new_fn()" },
        },
      },
    },
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-edit",
          status: "completed",
        },
      },
    },
  ]);

  assert.equal(out[0].params.update.title, "Edit");
  assert.deepEqual(out[0].params.update.rawInput, {
    file_path: "/repo/src/a.rs",
    old_string: "old_fn()",
    new_string: "new_fn()",
    replace_all: true,
  });
  assert.equal(out[1].params.update.title, "Edit");
});

test("fans out multi-edit Edits array into individual Edit tool calls", () => {
  const out = runProxy([
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-multi",
          title: "File src/b.rs",
          kind: "edit",
          rawInput: {
            Path: "/repo/src/b.rs",
            Edits: [
              { Target: "alpha", Replacement: "ALPHA" },
              { Target: "beta", Replacement: "BETA" },
            ],
          },
        },
      },
    },
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-multi",
          status: "completed",
        },
      },
    },
  ]);

  assert.equal(out.length, 4);
  assert.equal(out[0].params.update.toolCallId, "tc-multi__e0");
  assert.equal(out[0].params.update.title, "Edit");
  assert.equal(out[0].params.update.rawInput.old_string, "alpha");
  assert.equal(out[1].params.update.toolCallId, "tc-multi__e1");
  assert.equal(out[1].params.update.rawInput.old_string, "beta");
  assert.equal(out[2].params.update.toolCallId, "tc-multi__e0");
  assert.equal(out[2].params.update.status, "completed");
  assert.equal(out[3].params.update.toolCallId, "tc-multi__e1");
  assert.equal(out[3].params.update.status, "completed");
});

test("buffers empty streaming tool_call and resolves standard ACP diff content block", () => {
  const out = runProxy([
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-diff",
          title: "Editing app.ts",
          kind: "edit",
          rawInput: {},
        },
      },
    },
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-diff",
          status: "completed",
          content: [{ type: "diff", path: "/repo/app.ts", oldText: "v1", newText: "v2" }],
        },
      },
    },
  ]);

  assert.equal(out.length, 2);
  assert.equal(out[0].params.update.sessionUpdate, "tool_call");
  assert.equal(out[0].params.update.title, "Edit");
  assert.deepEqual(out[0].params.update.rawInput, {
    file_path: "/repo/app.ts",
    old_string: "v1",
    new_string: "v2",
    replace_all: false,
  });
  assert.equal(out[1].params.update.sessionUpdate, "tool_call_update");
  assert.equal(out[1].params.update.title, "Edit");
});
