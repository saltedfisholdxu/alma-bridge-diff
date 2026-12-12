# alma-bridge-diff

[English](./README.md) | [简体中文](./README.zh-CN.md)

一个轻量、零依赖的本地 stdio 桥接层：实时规范化 **ACP（Agent Client Protocol）** 的文件读写事件，让 **Alma 右侧的「变更（Changes）」Tab 和线程 diff 统计** 原生支持所有 ACP 代理（Antigravity CLI、Cursor CLI、Gemini CLI、DeepSeek Harness 等）。

---

## 为什么需要它

在 Alma 里使用 ACP 类型的模型/CLI 修改代码时，工作区明明已经改了一堆文件，右侧 **「变更」** 面板却一直显示 `无文件变更 / AI 修改的文件会显示在这里`。

**根因：**

- Alma 的「变更」面板（`/api/threads/:threadId/file-writes` 与 `/diff-stats`）在服务端只识别 `tool-Write`（`{ file_path, content }`）和 `tool-Edit`（`{ file_path, old_string, new_string }`）。
- ACP 子进程上报的工具调用带有各自的展示标题和参数名（例如 `title: "File src/main.rs"` 搭配 `{ Path, Target, Replacement }`、`{ Path, Edits: [...] }`，或标准 ACP `diff` 内容块），与 Alma 的预期字段对不上号。
- 直接修改 `Alma.app` 会破坏 macOS 代码签名，而且每次客户端更新都会被覆盖。

`alma-bridge-diff` 夹在 Alma 和 ACP CLI 之间的本地 stdio 管道上，只对文件写入/编辑事件做字段翻译，**不动 `Alma.app`，也不动任何 ACP 二进制文件**。

---

## 核心作用与原理

```text
Alma  <── stdio (NDJSON) ──>  alma-bridge-diff  <── stdio (NDJSON) ──>  ACP CLI (agy / cursor-agent / gemini / dsh)
                                     │
                 统一映射 Write / Edit / 多处批量 Edits / 标准 ACP diff
                 其它所有消息（文本、思考、读文件、命令、握手）原样透传
```

- **整文件写入**（`Path` + `Content` 或通用 `path` + `content`，自动跳过 `Append: true`）→ 映射为 `title: "Write"` + `{ file_path, content }`
- **单处编辑**（`Target`/`Replacement`、`old_string`/`new_string`、`old_str`/`new_str`、`oldText`/`newText`）→ 映射为 `title: "Edit"` + `{ file_path, old_string, new_string, replace_all }`
- **多处批量编辑**（如 `Edits: [{ Target, Replacement }, ...]`）→ 自动拆分成多条独立的 `Edit` 事件（`toolCallId__e0`、`toolCallId__e1`…）并同步扇出完成状态，确保每一处改动都能进入「变更」面板与行数统计
- **流式延迟参数 & 标准 ACP `diff` 块** → 若初始 `tool_call` 带 `kind: "edit"` 但 `rawInput` 为空，会短暂缓冲，待 `tool_call_update` 带来真实参数或 `{ type: "diff", path, oldText, newText }` 后再统一输出
- **安全兜底** → 非编辑类工具、对话文本、权限请求乃至非 JSON 行全部原样字节级透传，任何异常均回退透传，不影响会话稳定性

---

## 一键安装

请先确保 **Alma 正在运行**，然后在终端执行：

```bash
curl -fsSL https://raw.githubusercontent.com/saltedfisholdxu/alma-bridge-diff/main/install.sh | bash
```

或者克隆仓库后本地执行（支持 `--dry-run` 预览）：

```bash
git clone https://github.com/saltedfisholdxu/alma-bridge-diff.git
cd alma-bridge-diff
./install.sh --dry-run   # 预览将要包装哪些 ACP provider
./install.sh             # 一键安装并接入 Alma 中所有 ACP provider
```

`install.sh` 会自动完成：

1. 将代理脚本安装到 `~/.local/bin/alma-bridge-diff.mjs`。
2. 通过 Alma 本地接口（`http://127.0.0.1:23001/api/providers`）发现所有 `type === "acp"` 的 provider。
3. 把每个 provider 原来的 `acpCommand` 备份到 `~/.config/alma-bridge-diff/backup.json`（重复运行幂等，不会覆盖原始备份）。
4. 为每个 ACP provider 生成轻量包装脚本 `~/.local/bin/alma-bridge-diff-wrap-<providerId>`（保留你原有的代理脚本和环境变量），并自动更新 Alma 配置。

> **提示：** 安装后重启一下 Alma（或新开一个线程触发重新拉起 ACP 子进程），后续改文件就会实时出现在右侧 **「变更」** Tab 里。安装前已经落盘的历史消息仍保持旧格式，可在相邻的 **「提交」** Tab 查看 Git diff。

---

## 一键卸载

自动从 `~/.config/alma-bridge-diff/backup.json` 恢复所有 provider 原来的 `acpCommand`，并清理脚本文件：

```bash
curl -fsSL https://raw.githubusercontent.com/saltedfisholdxu/alma-bridge-diff/main/uninstall.sh | bash
```

---

## 手动接入示例

如果你有自己的 ACP wrapper 脚本，也可以直接这样挂接：

```sh
#!/bin/sh
NODE_BIN="/Applications/Alma.app/Contents/Resources/alma-server/runtime/node"
[ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"
exec "$NODE_BIN" "$HOME/.local/bin/alma-bridge-diff.mjs" /path/to/your-acp-cli "$@"
```

---

## 运行测试

需要 Node.js >= 18（或直接使用 Alma 内置的 Node 运行时）：

```bash
node --test test/*.test.mjs
```

---

## 隐私与服务条款（ToS）说明

- **100% 纯本地展示适配**：仅处理本地 ACP 子进程输出给 Alma 前端的 `stdout` JSON-RPC 数据流。
- **不碰网络、鉴权与二进制**：不拦截任何网络请求，不读取/修改 OAuth Token 或 API Key，不修改 `Alma.app` 或官方 CLI 本体，也不涉及任何绕过配额或限流的行为。

---

## 开源协议

[Apache-2.0](./LICENSE)
