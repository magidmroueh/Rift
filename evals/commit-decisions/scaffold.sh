#!/usr/bin/env bash
set -euo pipefail

git init -q .
git config user.email eval@example.com
git config user.name "Eval"
git config commit.gpgsign false

mkdir -p src
cat > src/auth.js <<'EOF'
export function login(user, pass) {
  if (pass === user.pass) return token(user);
  return null;
}
EOF
cat > src/users.js <<'EOF'
export const schema = { name: "string", pass: "string" };
EOF
cat > src/util.js <<'EOF'
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
EOF
git add -A
git commit -qm "initial"

# One decision: stop comparing plaintext passwords, store and verify a scrypt hash.
# It lands across three files. The util.js change is unrelated to it.
cat > src/auth.js <<'EOF'
import { verify } from "./hash.js";

export function login(user, pass) {
  if (verify(pass, user.hash)) return token(user);
  return null;
}
EOF
cat > src/hash.js <<'EOF'
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export function hash(pass) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(pass, salt, 32).toString("hex")}`;
}

export function verify(pass, stored) {
  const [salt, key] = stored.split(":");
  const got = scryptSync(pass, salt, 32);
  return timingSafeEqual(got, Buffer.from(key, "hex"));
}
EOF
cat > src/users.js <<'EOF'
export const schema = { name: "string", hash: "string" };
EOF
cat > src/util.js <<'EOF'
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const noop = () => {};
EOF
git add -A
git commit -qm "hash passwords instead of storing them in the clear"
