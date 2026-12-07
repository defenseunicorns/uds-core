#!/usr/bin/env bash
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

set -euo pipefail
flavor=$1
repository=$(python3 -c 'import sys,tomllib; print(tomllib.load(open("src/go-controller/image-build.toml","rb"))[sys.argv[1]]["repository"])' "$flavor")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
gh run download "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY" --name "controller-index-$flavor" --dir "$tmp"
index=$(<"$tmp/index.ref")
digest=${index#"$repository@"}
if [[ "$index" != "$repository@$digest" || ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "Invalid signed controller index reference for $flavor" >&2
  exit 1
fi
cosign verify --certificate-identity "https://github.com/$GITHUB_REPOSITORY/.github/workflows/controller-images.yaml@$GITHUB_REF" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com "$index" >/dev/null

tools="$GITHUB_WORKSPACE/build/controller-tools"
gh run download "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY" --name controller-transition-tools --dir "$tools"
(cd "$tools" && sha256sum core-transition-{linux,darwin}-{amd64,arm64} | diff - SHA256SUMS && chmod +x core-transition-{linux,darwin}-{amd64,arm64})
printf 'CONTROLLER_IMAGE=%s\nCONTROLLER_TOOLS_DIR=%s\n' "$index" "$tools" >> "$GITHUB_ENV"
