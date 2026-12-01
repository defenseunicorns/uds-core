#!/usr/bin/env bash
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

set -euo pipefail

velero_dir=$2
version=$(uds zarf tools yq -er '.variables[] | select(.name == "VELERO_CRD_VERSION") | .default' "$velero_dir/tasks.yaml")
if [[ ! "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "ERROR: expected a pinned Velero application release, got '$version'" >&2
  exit 1
fi

check_version() {
  local flavor values_file tag digest failed=0
  for flavor in upstream unicorn registry1; do
    if ! values_file=$(FLAVOR="$flavor" uds zarf tools yq -er '
      .components[] | select(.only.flavor == strenv(FLAVOR)) |
      .charts[] | select(.name == "velero") | .valuesFiles | select(length == 1) | .[0]
    ' "$velero_dir/zarf.yaml") || [[ ! -f "$velero_dir/$values_file" ]]; then
      echo "ERROR: Velero $flavor: expected a single server image override file" >&2
      failed=1
      continue
    fi

    tag=$(uds zarf tools yq -r '.image.tag // ""' "$velero_dir/$values_file")
    # shellcheck disable=SC2016 # $values is a yq variable.
    digest=$(uds zarf tools yq eval-all -r '. as $values ireduce ({}; . * $values) | .image.digest // ""' \
      "$velero_dir/values/values.yaml" "$velero_dir/$values_file")
    if [[ -n "$digest" ]]; then
      echo "ERROR: Velero $flavor: an image digest overrides the server tag; cannot verify the CRD release" >&2
      failed=1
    elif [[ "$tag" != "$version" ]]; then
      echo "ERROR: Velero $flavor: server image tag '${tag:-missing}' does not match CRD release '$version'" >&2
      failed=1
    fi
  done
  if (( failed )); then
    return 1
  fi
  echo "Velero server image tags match CRD release $version (upstream, unicorn, registry1)"
}

update_crds() {
  local url archive_root api file name output_dir license copyright
  url="https://codeload.github.com/velero-io/velero/tar.gz/refs/tags/$version"
  archive_root="velero-${version#v}/config/crd"
  output_dir="$velero_dir/chart/templates/crds"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  echo "Downloading Velero $version CRDs from $url"
  if ! curl --fail --silent --show-error --location --max-time 120 -o "$tmp/release.tgz" "$url"; then
    echo "ERROR: could not download Velero $version CRD sources from $url; vendored files unchanged" >&2
    return 1
  fi
  if ! tar -xzf "$tmp/release.tgz" -C "$tmp" "$archive_root/v1/bases" "$archive_root/v2alpha1/bases"; then
    echo "ERROR: could not extract Velero $version v1 and v2alpha1 CRD sources; vendored files unchanged" >&2
    return 1
  fi

  mkdir "$tmp/crds"
  for api in v1 v2alpha1; do
    for file in "$tmp/$archive_root/$api/bases"/velero.io_*.yaml; do
      if [[ ! -s "$file" ]]; then
        echo "ERROR: missing Velero $version $api CRD source: $file; vendored files unchanged" >&2
        return 1
      fi
      name=${file##*/velero.io_}
      # Keep the label that Core uses to adopt CRDs on upgrade, without reformatting the upstream schema.
      if ! awk -v crd="${name%.yaml}.velero.io" '
        /^metadata:$/ { metadata = 1 }
        /^spec:$/ { metadata = 0 }
        metadata && /^  labels:/ { exit 1 }
        metadata && $0 == "  name: " crd {
          print "  labels:\n    component: velero"
          found = 1
        }
        { print }
        END { if (!found) exit 1 }
      ' "$file" > "$tmp/crds/$name"; then
        echo "ERROR: unexpected metadata in Velero $version CRD source $name; vendored files unchanged" >&2
        return 1
      fi
    done
  done

  license=$(uds zarf tools yq -er '.license' .license_config.yaml)
  copyright=$(uds zarf tools yq -er '.copyright' .license_config.yaml)
  addlicense -c "$copyright" -l "$license" -s=only "$tmp/crds"
  cp "$tmp/crds/"*.yaml "$output_dir/"
  for file in "$output_dir/"*.yaml; do
    if [[ ! -f "$tmp/crds/${file##*/}" ]]; then
      rm "$file"
    fi
  done
  echo "Updated Velero $version CRDs in $output_dir"
}

case "$1" in
  check) check_version ;;
  update) update_crds ;;
esac
