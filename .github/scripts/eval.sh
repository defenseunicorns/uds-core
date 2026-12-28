#!/usr/bin/env bash
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
set -euo pipefail

registry=ghcr.io/defenseunicorns/packages/private/uds/eval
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

# A repository name alone does not guarantee GHCR visibility. Bootstrap new
# repositories with an empty layer before sending any licensed content.
require_private() {
  local endpoint="orgs/defenseunicorns/packages/container/packages%2Fprivate%2Fuds%2Feval%2F$1"
  local visibility
  if ! visibility=$(gh api "$endpoint" --jq .visibility 2>visibility.err); then
    if [[ -z "${ARCH:-}" ]] || ! grep -q '(HTTP 404)' visibility.err; then
      cat visibility.err >&2
      exit 1
    fi
    tar -cf empty.tar --files-from /dev/null
    crane append -f empty.tar -t "$registry/$1:bootstrap-$GITHUB_RUN_ID-$ARCH"
    visibility=$(read_after_write gh api "$endpoint" --jq .visibility)
  fi
  [[ "$visibility" == private ]] || { echo "Expected private GHCR package $1" >&2; exit 1; }
}

case "$1" in
  stage)
    mkdir -p build/signed
    refs='{}'
    for name in "${packages[@]}"; do
      require_private "$name"
      file="zarf-package-$name-$ARCH-$version"
      uds zarf package sign "build/$file.tar.zst" --keyless --confirm --output build/signed
      # The checkpoint has no Zarf flavor. All eval tags include the flavor.
      signed="build/signed/$file-unicorn.tar.zst"
      if [[ "$name" == k3d-core-slim-dev ]]; then signed="build/signed/$file.tar.zst"; fi
      uds zarf package verify "$signed" --certificate-identity "https://github.com/$GITHUB_WORKFLOW_REF" \
        --certificate-oidc-issuer https://token.actions.githubusercontent.com
      tag="stage-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$ARCH"
      uds zarf package publish "$signed" "oci://$registry" --tag "$tag" --retries 3
      digest=$(read_after_write crane digest "$registry/$name:$tag")
      refs=$(jq -c --arg name "$name" --arg digest "$digest" '.[$name] = $digest' <<< "$refs")
    done
    echo "$ARCH=$refs" >> "$GITHUB_OUTPUT"
    ;;
  publish)
    declare -A indexes
    for name in "${packages[@]}"; do
      require_private "$name"
      repo="$registry/$name"
      amd=$(jq -er --arg name "$name" '.[$name]' <<< "$AMD64")
      arm=$(jq -er --arg name "$name" '.[$name]' <<< "$ARM64")
      index=$(crane index append "$repo@$amd" -m "$repo@$arm" --flatten)
      crane manifest "$index" | jq -e '[.manifests[].platform.architecture] | sort == ["amd64","arm64"]'
      indexes[$name]=$index
    done

    echo "### $version-unicorn from $GITHUB_SHA" >> "$GITHUB_STEP_SUMMARY"
    for name in "${packages[@]}"; do
      target="$registry/$name:$version-unicorn"
      # A failed publish can resume only if earlier tags still match exactly.
      if [[ $(crane digest "$target" 2>/dev/null || true) != "${indexes[$name]#*@}" ]]; then
        crane copy --no-clobber "${indexes[$name]}" "$target"
        [[ $(read_after_write crane digest "$target") == "${indexes[$name]#*@}" ]]
      fi
      echo "- \`oci://${indexes[$name]}\`" >> "$GITHUB_STEP_SUMMARY"
    done
    ;;
  *) exit 1 ;;
esac
