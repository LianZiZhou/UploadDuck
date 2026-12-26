#!/usr/bin/env bash
# Starts the server given as argument for test/interop/external.test.ts.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [ "${GITHUB_ACTIONS:-}" != true ]; then
  echo "This script changes the system and is meant for GitHub Actions only." >&2
  exit 1
fi
source "$here/common.sh"
source "$here/servers/$1.sh"
export_targets
