#!/usr/bin/env bash
set -euo pipefail

git init -q .
git config user.email eval@example.com
git config user.name "Eval"
git config commit.gpgsign false

mkdir -p src
cat > src/cart.js <<'EOF'
export function total(items) {
  return items.reduce((sum, i) => sum + i.price, 0);
}
EOF
git add -A
git commit -qm "initial"

# Left uncommitted and unstaged on purpose.
cat > src/cart.js <<'EOF'
export function total(items, taxRate = 0) {
  const net = items.reduce((sum, i) => sum + i.price * i.qty, 0);
  return net * (1 + taxRate);
}
EOF
