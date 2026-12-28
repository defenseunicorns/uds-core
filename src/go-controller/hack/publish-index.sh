#!/usr/bin/env bash
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

set -euo pipefail
flavor=$1
tag=$2
directory="build/controller/$flavor"
repository=$(python3 -c 'import sys,tomllib; print(tomllib.load(open("src/go-controller/image-build.toml","rb"))[sys.argv[1]]["repository"])' "$flavor")
identity="https://github.com/$GITHUB_REPOSITORY/.github/workflows/controller-images.yaml@$GITHUB_REF"
verify=(--certificate-identity "$identity" --certificate-oidc-issuer https://token.actions.githubusercontent.com)

# Each receipt identifies the signed image pushed by this architecture job.
refs=()
for arch in amd64 arm64; do
  ref=$(<"$directory/$arch/published.ref")
  digest=${ref#"$repository@"}
  if [[ "$ref" != "$repository@$digest" || ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "Invalid $flavor/$arch publication reference" >&2
    exit 1
  fi
  cosign verify "${verify[@]}" "$ref" >/dev/null
  refs+=("$ref")
done

docker buildx imagetools create --tag "$repository:$tag" --metadata-file "$directory/index.json" "${refs[@]}"
digest=$(jq -er '."containerimage.descriptor".digest | select(test("^sha256:[0-9a-f]{64}$"))' "$directory/index.json")
index="$repository@$digest"
# Check the registry's content-addressed index, including each child mapping.
crane manifest "$index" | jq -e --arg amd64 "${refs[0]#*@}" --arg arm64 "${refs[1]#*@}" '
  [.manifests[] | [.platform.os, .platform.architecture, .digest]] | sort ==
  ([["linux", "amd64", $amd64], ["linux", "arm64", $arm64]] | sort)
' >/dev/null
cosign sign --yes "$index"
cosign verify "${verify[@]}" "$index" >/dev/null
printf '%s\n' "$index" > "$directory/index.ref"
