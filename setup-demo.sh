#!/usr/bin/env bash
# Recreates the sample-workspace git repo used by the F5 dev host.
set -euo pipefail
cd "$(dirname "$0")"

if [ -d sample-workspace/.git ]; then
  echo "sample-workspace already initialized"
  exit 0
fi

mkdir -p sample-workspace
cd sample-workspace
git init -q
echo "# Sample" > README.md
echo "console.log('hello')" > app.js
git add .
git commit -q -m "init"
echo "console.log('hello world!')" > app.js
echo "// new feature" > new-feature.js
echo "sample-workspace ready (with uncommitted changes for the demo)"
