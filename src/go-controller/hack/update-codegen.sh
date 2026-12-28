#!/usr/bin/env bash
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

set -euo pipefail
cd "$(dirname "$0")/.."

python3 hack/generate-types.py
api=api/uds/v1alpha1
gofmt -w "$api/package.go" "$api/clusterconfig.go"
go tool deepcopy-gen --go-header-file hack/boilerplate.go.txt \
  --output-file zz_generated.deepcopy.go "./$api"
