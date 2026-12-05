#!/usr/bin/env bash
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

set -euo pipefail

source_dir=src/velero
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
cp "$source_dir/tasks.yaml" "$source_dir/zarf.yaml" "$fixture"
cp -R "$source_dir/values" "$fixture/values"

check() {
  bash "$source_dir/crds.sh" check "$fixture"
}

# The repository configuration must pass without changing any flavor.
check

# Derive a different valid tag from the current pin, not from a historical release.
version=$(uds zarf tools yq -er '.variables[] | select(.name == "VELERO_CRD_VERSION") | .default' "$fixture/tasks.yaml")
patch=${version##*.}
other_version="${version%.*}.$((patch + 1))"
for flavor in upstream unicorn registry1; do
  values_file="$fixture/values/$flavor-values.yaml"
  OTHER_VERSION="$other_version" uds zarf tools yq -i '.image.tag = strenv(OTHER_VERSION)' "$values_file"
  if output=$(check 2>&1); then
    echo "ERROR: checker accepted a mismatched $flavor server image" >&2
    exit 1
  fi
  if [[ "$output" != *"$flavor:"*"$other_version"*"$version"* ]]; then
    echo "ERROR: checker did not identify the $flavor version mismatch: $output" >&2
    exit 1
  fi
  cp "$source_dir/values/$flavor-values.yaml" "$values_file"
done

echo 'Velero CRD version regression checks passed'
