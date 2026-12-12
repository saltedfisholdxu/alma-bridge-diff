#!/usr/bin/env bash
set -euo pipefail

# alma-bridge-diff one-click uninstaller
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/saltedfisholdxu/alma-bridge-diff/main/uninstall.sh | bash
#   ./uninstall.sh [--api-url http://127.0.0.1:23001]

ALMA_API_URL="${ALMA_API_URL:-http://127.0.0.1:23001}"
BIN_DIR="${HOME}/.local/bin"
CONFIG_DIR="${HOME}/.config/alma-bridge-diff"
PROXY_PATH="${BIN_DIR}/alma-bridge-diff.mjs"
BACKUP_PATH="${CONFIG_DIR}/backup.json"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --api-url) ALMA_API_URL="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: uninstall.sh [--api-url <url>]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

find_node() {
  local alma_node="/Applications/Alma.app/Contents/Resources/alma-server/runtime/node"
  if [[ -x "$alma_node" ]]; then
    echo "$alma_node"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js not found." >&2
  exit 1
fi

echo "==> Uninstalling alma-bridge-diff"

if [[ -f "$BACKUP_PATH" ]]; then
  ALMA_API_URL="$ALMA_API_URL" BACKUP_PATH="$BACKUP_PATH" "$NODE_BIN" - <<'EOF'
const fs = require("node:fs");

const apiUrl = process.env.ALMA_API_URL;
const backupPath = process.env.BACKUP_PATH;

async function main() {
  const backup = JSON.parse(fs.readFileSync(backupPath, "utf8"));
  const entries = Object.entries(backup.providers || {});
  for (const [id, info] of entries) {
    try {
      const res = await fetch(`${apiUrl}/api/providers/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acpCommand: info.acpCommand }),
      });
      if (res.ok) {
        console.log(`  - [restored] ${id} -> ${info.acpCommand}`);
      } else {
        console.error(`  - [warn]     ${id}: HTTP ${res.status} while restoring`);
      }
    } catch (err) {
      console.error(`  - [warn]     Could not reach Alma at ${apiUrl} to restore ${id}.`);
      console.error("               Make sure Alma is running and re-run uninstall.sh.");
      process.exit(1);
    }
    if (info.shimPath && fs.existsSync(info.shimPath)) {
      fs.unlinkSync(info.shimPath);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
EOF
  rm -f "$BACKUP_PATH"
  rmdir "$CONFIG_DIR" 2>/dev/null || true
else
  echo "    No backup found at ${BACKUP_PATH}; removing proxy files only."
fi

rm -f "$PROXY_PATH" "${BIN_DIR}"/alma-bridge-diff-wrap-* 2>/dev/null || true
echo "==> Uninstalled cleanly. Restart Alma to drop any running bridged ACP sessions."
