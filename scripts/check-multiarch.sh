#!/bin/bash
# Copyright 2025-2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="${1:-$SCRIPT_DIR/../src}"

# Release images are first published after merge. Only a PR with successful
# native builds can substitute that evidence for the two exact packaged refs.
candidate_images=()
if [[ "${CONTROLLER_BUILDS_VERIFIED:-false}" == true ]]; then
    if [[ "${GITHUB_EVENT_NAME:-}" != pull_request ]]; then
        echo "Controller candidate builds can only be used for a pull request" >&2
        exit 1
    fi
    repo_root="$SCRIPT_DIR/.."
    core_version=$(jq -er '.["."] | select(type == "string" and length > 0)' "$repo_root/.release-please-manifest.json")
    for flavor in upstream unicorn; do
        repository=$(uds zarf tools yq -er -oy ".${flavor}.repository" "$repo_root/src/go-controller/image-build.toml")
        packaged=$(uds zarf tools yq -er '.image.reference' "$repo_root/src/go-controller/values/$flavor.yaml")
        if [[ "$packaged" != "$repository:$core_version" ]]; then
            echo "Controller $flavor package reference must match the build repository and Core version" >&2
            exit 1
        fi
        candidate_images+=("$packaged")
    done
fi

# Retry crane manifest against transient registry failures.
MAX_ATTEMPTS="${CRANE_MAX_ATTEMPTS:-2}"
RETRY_DELAY="${CRANE_RETRY_DELAY:-3}"

fetch_manifest() {
    local image="$1"
    local attempt=1
    local manifest=""
    local delay="$RETRY_DELAY"
    while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
        if manifest=$(crane manifest "$image" 2>/dev/null) && [ -n "$manifest" ]; then
            printf '%s' "$manifest"
            return 0
        fi
        if [ "$attempt" -lt "$MAX_ATTEMPTS" ]; then
            echo "  retry $attempt/$((MAX_ATTEMPTS - 1)) after ${delay}s" >&2
            sleep "$delay"
            delay=$((delay * 2))
        fi
        attempt=$((attempt + 1))
    done
    return 1
}

# Create temporary files and ensure cleanup no matter script outcome
TEMP_IMAGES=$(mktemp)
TEMP_MISSING=$(mktemp)
trap "rm -f $TEMP_IMAGES $TEMP_MISSING" EXIT

echo "Scanning $SRC_DIR for images from all declared flavors..."

# Render each declared flavor so Zarf resolves component imports and image lists.
find "$SRC_DIR" -name "zarf.yaml" -type f -print0 |
while IFS= read -r -d '' ZARF_YAML; do
    PACKAGE_DIR="${ZARF_YAML%/zarf.yaml}"
    if ! FLAVORS=$(uds zarf tools yq -r '.components[].only.flavor // ""' "$ZARF_YAML" | sort -u); then
        echo "ERROR: Failed to extract flavors from $ZARF_YAML" >&2
        exit 1
    fi
    while IFS= read -r FLAVOR; do
        [ -n "$FLAVOR" ] || continue
        uds zarf dev inspect definition "$PACKAGE_DIR" --flavor "$FLAVOR" --no-color --log-level error |
            uds zarf tools yq -rN '.components[].images[]?' >> "$TEMP_IMAGES"
    done <<< "$FLAVORS"
done

sort -u -o "$TEMP_IMAGES" "$TEMP_IMAGES"

TOTAL=$(wc -l < "$TEMP_IMAGES")
echo "Found $TOTAL images"
echo ""

# Check each image
COUNT=0
> "$TEMP_MISSING"

cat "$TEMP_IMAGES" | while read -r IMAGE; do
    COUNT=$((COUNT + 1))
    echo "[$COUNT/$TOTAL] $IMAGE"

    if [[ ${#candidate_images[@]} -eq 2 ]] && [[ "$IMAGE" == "${candidate_images[0]}" || "$IMAGE" == "${candidate_images[1]}" ]]; then
        echo "  Verified by the PR controller builds for linux/amd64 and linux/arm64"
        continue
    fi

    MANIFEST=$(fetch_manifest "$IMAGE" || echo "")

    if [ -z "$MANIFEST" ]; then
        echo "  ERROR: Failed to fetch after $MAX_ATTEMPTS attempts"
        echo "$IMAGE" >> "$TEMP_MISSING"
        continue
    fi

    AMD64=$(echo "$MANIFEST" | jq -r '.manifests[]?.platform.architecture' 2>/dev/null | grep -c "amd64" || echo "0" | tr -d '\n')
    ARM64=$(echo "$MANIFEST" | jq -r '.manifests[]?.platform.architecture' 2>/dev/null | grep -c "arm64" || echo "0" | tr -d '\n')

    # Ensure we have clean integers
    AMD64=${AMD64//[^0-9]/}
    ARM64=${ARM64//[^0-9]/}
    AMD64=${AMD64:-0}
    ARM64=${ARM64:-0}

    missing_arches=()
    [ "$AMD64" -eq 0 ] && missing_arches+=("amd64")
    [ "$ARM64" -eq 0 ] && missing_arches+=("arm64")

    if [ ${#missing_arches[@]} -gt 0 ]; then
        missing_key=$(IFS=,; echo "${missing_arches[*]}")
        available_arches=$(echo "$MANIFEST" | jq -r '.manifests[]?.platform.architecture // .architecture // "unknown"' 2>/dev/null | paste -sd "," -)
        echo "  ✗ MISSING [$missing_key]"${available_arches:+" (found: $available_arches)"}
        echo "$missing_key|$IMAGE" >> "$TEMP_MISSING"
    else
        echo "  ✓ OK"
    fi
done

echo ""
echo "=========================================="
MISSING_COUNT=$(wc -l < "$TEMP_MISSING")
echo "Images missing amd64/arm64: $MISSING_COUNT"

if [ "$MISSING_COUNT" -gt 0 ]; then
    echo ""
    echo "Missing multi-arch support:"
    cat "$TEMP_MISSING"
    exit 1
fi
