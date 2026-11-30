#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> Building React frontend (web/)"
npm --prefix "$ROOT_DIR/web" run build

echo "==> Syncing web/dist -> admin/internal/server/dist"
rm -rf "$ROOT_DIR/admin/internal/server/dist"
cp -r "$ROOT_DIR/web/dist" "$ROOT_DIR/admin/internal/server/dist"
touch "$ROOT_DIR/admin/internal/server/dist/.gitkeep"

echo "==> Building single-binary Go admin backend (bin/per-bot-admin)"
GO_BIN="$(command -v go || true)"
if [[ -z "$GO_BIN" && -x /snap/bin/go ]]; then
  GO_BIN="/snap/bin/go"
fi
if [[ -z "$GO_BIN" ]]; then
  echo "Error: go binary not found in PATH or /snap/bin/go" >&2
  exit 1
fi
mkdir -p "$ROOT_DIR/bin"
(
  cd "$ROOT_DIR/admin"
  "$GO_BIN" mod tidy
  "$GO_BIN" test ./...
  "$GO_BIN" build -o "$ROOT_DIR/bin/per-bot-admin" ./cmd/per-bot-admin
)

echo "==> Done: $ROOT_DIR/bin/per-bot-admin"
