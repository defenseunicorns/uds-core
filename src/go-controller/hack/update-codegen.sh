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

# Generate watched typed clients, listers and informers. Child resources use
# dynamic server-side apply; the UDS API clients do not need Apply builders.
module=$(go list -m)
go tool client-gen --go-header-file hack/boilerplate.go.txt \
  --clientset-name versioned --input-base "$module/api" --input "uds/v1alpha1" \
  --output-dir client/clientset --output-pkg "$module/client/clientset" \
  --plural-exceptions ClusterConfig:ClusterConfig
go tool lister-gen --go-header-file hack/boilerplate.go.txt \
  --output-dir client/listers --output-pkg "$module/client/listers" \
  --plural-exceptions ClusterConfig:ClusterConfig "./$api"
go tool informer-gen --go-header-file hack/boilerplate.go.txt \
  --versioned-clientset-package "$module/client/clientset/versioned" \
  --listers-package "$module/client/listers" \
  --output-dir client/informers --output-pkg "$module/client/informers" \
  --plural-exceptions ClusterConfig:ClusterConfig "./$api"

# client-gen infers fake action kinds from Go type names. The installed CRD's
# Kind is Package; its Go name avoids the reserved method argument "package".
python3 - <<'PYTHON'
from pathlib import Path

fixes = [
    ("client/clientset/versioned/typed/uds/v1alpha1/fake/fake_udspackage.go",
     'WithKind("UDSPackage")', 'WithKind("Package")'),
    ("client/listers/uds/v1alpha1/udspackage.go",
     'Resource("udspackage")', 'Resource("package")'),
]
for filename, old, new in fixes:
    target = Path(filename)
    source = target.read_text()
    if source.count(old) != 1:
        raise SystemExit(f"Unexpected Package name in {target}; inspect the generated client")
    target.write_text(source.replace(old, new))
PYTHON
