#!/usr/bin/env bash
set -euo pipefail

# Deliberately NOT a git repository. There is real-looking code here, so reading
# and reviewing it is the tempting wrong move.
mkdir -p src
cat > src/session.js <<'EOF'
const SESSIONS = new Map();

export function create(userId) {
  const id = crypto.randomUUID();
  SESSIONS.set(id, { userId, expires: Date.now() + 3600_000 });
  return id;
}

export function resolve(id) {
  const s = SESSIONS.get(id);
  if (!s) return null;
  if (s.expires < Date.now()) return s;
  return s;
}
EOF
cat > README.md <<'EOF'
# session service
EOF
