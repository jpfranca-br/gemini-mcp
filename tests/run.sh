#!/usr/bin/env bash
# End-to-end test against a fake Gemini API: OAuth (DCR, PKCE, refresh rotation),
# MCP tools, slow-image → job_id → check_image, list_jobs, file serving.
# Needs: node 22+, python 3. No Docker, no real API key.
set -euo pipefail
cd "$(dirname "$0")/.."

DATA="$(mktemp -d)"
cleanup() { kill "${MOCK_PID:-}" "${SRV_PID:-}" 2>/dev/null || true; rm -rf "$DATA"; }
trap cleanup EXIT

HASH="$(printf 'correct horse battery' | node server.mjs hash-password)"

# Retention test fixtures: one old and one fresh file / job record (node, so it works on macOS and Linux)
OLD=00000000-0000-0000-0000-000000000001; NEW=00000000-0000-0000-0000-000000000002
node -e '
const fs = require("fs"), [d, o, n] = process.argv.slice(1);
fs.mkdirSync(d + "/files", { recursive: true }); fs.mkdirSync(d + "/jobs", { recursive: true });
const old = new Date(Date.now() - 40 * 86400e3), recent = new Date(Date.now() - 3600e3);
fs.writeFileSync(`${d}/files/${o}.jpg`, "old"); fs.utimesSync(`${d}/files/${o}.jpg`, old, old);
fs.writeFileSync(`${d}/files/${n}.jpg`, "new");
const job = (id, t) => JSON.stringify({ id, type: "image", status: "complete", created: t.toISOString(), finished: t.toISOString(), params: {} });
fs.writeFileSync(`${d}/jobs/${o}.json`, job(o, old)); fs.writeFileSync(`${d}/jobs/${n}.json`, job(n, recent));
' "$DATA" "$OLD" "$NEW"

DELAY=5000 node tests/mock_gemini.mjs & MOCK_PID=$!
DATA_DIR="$DATA" PORT=8098 PUBLIC_URL=http://localhost:8098 GEMINI_API_KEY=fake \
  ADMIN_PASSWORD_HASH="$HASH" GEMINI_BASE=http://localhost:9555 IMAGE_WAIT_MS=2000 FILE_RETENTION_DAYS=30 \
  node server.mjs > "$DATA/server.log" 2>&1 & SRV_PID=$!

for i in $(seq 1 20); do curl -fsS localhost:8098/healthz >/dev/null 2>&1 && break; sleep 0.3; done
python3 tests/oauth_flow.py

check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; exit 1; fi; }
check "retention removed old file" '[ ! -e "$DATA/files/$OLD.jpg" ]'
check "retention removed old job record" '[ ! -e "$DATA/jobs/$OLD.json" ]'
check "retention kept fresh file" '[ -e "$DATA/files/$NEW.jpg" ]'
check "retention kept fresh job record" '[ -e "$DATA/jobs/$NEW.json" ]'
echo "RETENTION OK"
