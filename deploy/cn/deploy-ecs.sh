#!/usr/bin/env bash
set -euo pipefail

# Lightweight incremental deploy script for Vanpower K12 CN (Aliyun ECS)
# Target host alias from ~/.ssh/config: aliyun-ecs (101.132.183.16)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
ECS_HOST="${ECS_HOST:-aliyun-ecs}"
REMOTE_BASE="${REMOTE_BASE:-/var/www/k12-cn}"

echo "=== 1. Building CN frontend (dist-cn) & backend (server/dist) ==="
cd "${ROOT_DIR}"
npm run build:cn
(cd server && npm run build)

echo "=== 2. Syncing artifacts to ${ECS_HOST}:${REMOTE_BASE} ==="
ssh "${ECS_HOST}" "mkdir -p ${REMOTE_BASE}/web ${REMOTE_BASE}/server ${REMOTE_BASE}/data ${REMOTE_BASE}/backups"
ssh "${ECS_HOST}" "if [ -f ${REMOTE_BASE}/data/k12_cn.db ]; then \
  TS=\$(date +%Y%m%d_%H%M%S); \
  BACKUP=${REMOTE_BASE}/backups/k12_cn_\${TS}.db; \
  if command -v sqlite3 >/dev/null 2>&1; then \
    sqlite3 ${REMOTE_BASE}/data/k12_cn.db \".backup '\${BACKUP}'\"; \
  else \
    cp ${REMOTE_BASE}/data/k12_cn.db \"\${BACKUP}\"; \
  fi; \
  ls -1t ${REMOTE_BASE}/backups/k12_cn_*.db 2>/dev/null | tail -n +15 | xargs -r rm -f; \
  echo \"Backed up SQLite DB to \${BACKUP}\"; \
fi"
rsync -avz --delete "${ROOT_DIR}/dist-cn/" "${ECS_HOST}:${REMOTE_BASE}/web/"
rsync -avz --delete \
  --exclude node_modules \
  --exclude .env \
  "${ROOT_DIR}/server/dist" \
  "${ROOT_DIR}/server/package.json" \
  "${ROOT_DIR}/server/package-lock.json" \
  "${ECS_HOST}:${REMOTE_BASE}/server/"

echo "=== 3. Installing Linux production dependencies & restarting k12-cn-api ==="
ssh "${ECS_HOST}" "cd ${REMOTE_BASE}/server && (npm ci --omit=dev || npm ci --omit=dev --registry=https://registry.npmmirror.com) && systemctl restart k12-cn-api && systemctl is-active k12-cn-api"

echo "=== 4. Verifying API health ==="
ssh "${ECS_HOST}" "for i in \$(seq 1 10); do \
  if curl -fsS http://127.0.0.1:8787/api/health | grep -q '\"ok\":true'; then \
    echo 'Health check OK'; exit 0; \
  fi; \
  sleep 1; \
done; \
echo 'Health check FAILED!' >&2; exit 1"

echo "=== Done! ==="
