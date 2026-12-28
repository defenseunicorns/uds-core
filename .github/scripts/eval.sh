#!/usr/bin/env bash
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
set -euo pipefail

repo=ghcr.io/defenseunicorns/packages/private/uds/snapshots/core
version=${GITHUB_REF_NAME#v}
packages=(core core-{crds,base,identity-authorization,logging,monitoring,runtime-security,backup-restore,metrics-server,portal} k3d-core-slim-dev)

# Newly written manifests and package metadata can take a few seconds to resolve.
read_after_write() {
  for delay in 1 2 4; do
    "$@" && return 0
    sleep "$delay"
  done
  "$@"
}

# Never create a package from this public repository. Check the existing
# Unicorn snapshot destination before building and again before each upload.
check_destination() {
  local path=${repo#ghcr.io/defenseunicorns/} visibility
  visibility=$(gh api "orgs/defenseunicorns/packages/container/${path//\//%2F}" --jq .visibility)
  [[ "$visibility" == internal ]] || { echo "Expected the internal Unicorn snapshot repository" >&2; exit 1; }
}

case "$1" in
  check) check_destination ;;
  stage)
    # Zarf appends the package name to the destination. Prepare its OCI
    # layout on loopback so all names can share one existing GHCR package.
    stage=127.0.0.1:5107
    mkdir -p build/registry
    crane registry serve --address "$stage" --disk build/registry >build/registry.log 2>&1 &
    pid=$!
    trap 'kill "$pid" || true' EXIT
    mkdir -p build/signed
    refs='{}'
    for name in "${packages[@]}"; do
      file="zarf-package-$name-$ARCH-$version"
      uds zarf package sign "build/$file.tar.zst" --keyless --confirm --output build/signed
      # The checkpoint has no Zarf flavor. All eval tags include the flavor.
      signed="build/signed/$file-unicorn.tar.zst"
      if [[ "$name" == k3d-core-slim-dev ]]; then signed="build/signed/$file.tar.zst"; fi
      uds zarf package verify "$signed" --certificate-identity "https://github.com/$GITHUB_WORKFLOW_REF" \
        --certificate-oidc-issuer https://token.actions.githubusercontent.com
      tag="eval-stage-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$ARCH-$name"
      kill -0 "$pid"
      uds zarf package publish "$signed" "oci://$stage/uds" --tag "$tag" --plain-http --retries 3
      check_destination
      digest=$(crane digest "$stage/uds/$name:$tag")
      crane copy --no-clobber "$stage/uds/$name@$digest" "$repo:$tag"
      [[ $(read_after_write crane digest "$repo:$tag") == "$digest" ]]
      refs=$(jq -c --arg name "$name" --arg digest "$digest" '.[$name] = $digest' <<< "$refs")
    done
    echo "$ARCH=$refs" >> "$GITHUB_OUTPUT"
    ;;
  publish)
    check_destination
    declare -A indexes
    for name in "${packages[@]}"; do
      amd=$(jq -er --arg name "$name" '.[$name]' <<< "$AMD64")
      arm=$(jq -er --arg name "$name" '.[$name]' <<< "$ARM64")
      index=$(crane index append "$repo@$amd" -m "$repo@$arm" --flatten)
      crane manifest "$index" | jq -e '[.manifests[].platform.architecture] | sort == ["amd64","arm64"]'
      indexes[$name]=$index
    done

    echo "### $version from $GITHUB_SHA" >> "$GITHUB_STEP_SUMMARY"
    for name in "${packages[@]}"; do
      check_destination
      target="$repo:eval-$name-$version-unicorn"
      # A failed publish can resume only if earlier tags still match exactly.
      if [[ $(crane digest "$target" 2>/dev/null || true) != "${indexes[$name]#*@}" ]]; then
        crane copy --no-clobber "${indexes[$name]}" "$target"
        [[ $(read_after_write crane digest "$target") == "${indexes[$name]#*@}" ]]
      fi
      echo "- $name \`oci://${indexes[$name]}\`" >> "$GITHUB_STEP_SUMMARY"
    done
    ;;
  *) exit 1 ;;
esac
