#!/usr/bin/env bash
set -euo pipefail

# Isolated one-time npm bootstrap publish script:
# Never touches ~/.npmrc, cleans temporary token config immediately on exit.
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

TMP_NPMRC="$(mktemp -t dot-iphone-mcp-npmrc.XXXXXX)"
chmod 600 "$TMP_NPMRC"
cleanup() {
  NPM_CONFIG_USERCONFIG="$TMP_NPMRC" npm logout >/dev/null 2>&1 || true
  rm -f "$TMP_NPMRC"
}
trap cleanup EXIT

export NPM_CONFIG_USERCONFIG="$TMP_NPMRC"
echo "1) Logging in with temporary isolated .npmrc (browser / OTP)..."
npm login --registry=https://registry.npmjs.org

echo "2) Running dot-iphone-mcp tests..."
npm test

echo "3) Publishing @oxmumu3/dot-iphone-mcp@1.0.0 publicly to npm..."
npm publish --access public --registry=https://registry.npmjs.org

echo "Done! Next, bind GitHub Actions Trusted Publisher in npmjs.com -> @oxmumu3/dot-iphone-mcp -> Settings:"
echo "  Repository owner: oxmumu3"
echo "  Repository name:  dot-iphone-mcp"
echo "  Workflow name:    npm-release.yml"
