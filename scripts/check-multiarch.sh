#!/bin/bash
# Copyright 2025-2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="${1:-$SCRIPT_DIR/../src}"

# Retry crane manifest against transient registry failures.
MAX_ATTEMPTS="${CRANE_MAX_ATTEMPTS:-2}"
RETRY_DELAY="${CRANE_RETRY_DELAY:-3}"
CRANE_CONCURRENCY="${CRANE_CONCURRENCY:-16}"
if ! [[ "$CRANE_CONCURRENCY" =~ ^[1-9][0-9]*$ ]]; then
    CRANE_CONCURRENCY=16
fi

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
TEMP_RESULTS_DIR=$(mktemp -d)
trap 'rm -rf "$TEMP_IMAGES" "$TEMP_MISSING" "$TEMP_RESULTS_DIR"' EXIT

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

TOTAL=$(wc -l < "$TEMP_IMAGES" | tr -d ' ')
echo "Found $TOTAL images (checking with concurrency $CRANE_CONCURRENCY)"
echo ""

check_image() {
    local idx="$1"
    local total="$2"
    local image="$3"
    local out_file="$4"
    local missing_file="$5"

    echo "[$idx/$total] $image" > "$out_file"

    local manifest
    manifest=$(fetch_manifest "$image" 2>> "$out_file" || echo "")

    if [ -z "$manifest" ]; then
        echo "  ERROR: Failed to fetch after $MAX_ATTEMPTS attempts" >> "$out_file"
        echo "$image" > "$missing_file"
        return 0
    fi

    local amd64 arm64
    amd64=$(printf '%s' "$manifest" | jq -r '.manifests[]?.platform.architecture' 2>/dev/null | grep -c "amd64" || true)
    arm64=$(printf '%s' "$manifest" | jq -r '.manifests[]?.platform.architecture' 2>/dev/null | grep -c "arm64" || true)

    # Ensure we have clean integers
    amd64=${amd64//[^0-9]/}
    arm64=${arm64//[^0-9]/}
    amd64=${amd64:-0}
    arm64=${arm64:-0}

    local missing_arches=()
    [ "$amd64" -eq 0 ] && missing_arches+=("amd64")
    [ "$arm64" -eq 0 ] && missing_arches+=("arm64")

    if [ ${#missing_arches[@]} -gt 0 ]; then
        local missing_key available_arches
        missing_key=$(IFS=,; echo "${missing_arches[*]}")
        available_arches=$(printf '%s' "$manifest" | jq -r '.manifests[]?.platform.architecture // .architecture // "unknown"' 2>/dev/null | paste -sd "," -)
        echo "  ✗ MISSING [$missing_key]${available_arches:+ (found: $available_arches)}" >> "$out_file"
        echo "$missing_key|$image" > "$missing_file"
    else
        echo "  ✓ OK" >> "$out_file"
    fi
}

# Bounded worker pool using a portable FIFO semaphore (macOS Bash 3.2 and Linux Bash 5).
fifo="${TEMP_RESULTS_DIR}/sem.fifo"
mkfifo "$fifo"
exec 3<>"$fifo"
rm -f "$fifo"
for ((i = 0; i < CRANE_CONCURRENCY; i++)); do
    printf '\n' >&3
done

COUNT=0
pids=()
while IFS= read -r IMAGE; do
    [ -n "$IMAGE" ] || continue
    COUNT=$((COUNT + 1))
    padded_idx=$(printf '%06d' "$COUNT")
    out_file="${TEMP_RESULTS_DIR}/${padded_idx}.out"
    missing_file="${TEMP_RESULTS_DIR}/${padded_idx}.missing"

    read -r <&3
    (
        trap 'printf "\n" >&3' EXIT
        check_image "$COUNT" "$TOTAL" "$IMAGE" "$out_file" "$missing_file" 3>&-
    ) &
    pids+=("$!")
done < "$TEMP_IMAGES"

worker_failed=0
if [ "${#pids[@]}" -gt 0 ]; then
    for pid in "${pids[@]}"; do
        if ! wait "$pid"; then
            worker_failed=1
        fi
    done
fi
exec 3>&-

> "$TEMP_MISSING"
for ((i = 1; i <= COUNT; i++)); do
    padded_idx=$(printf '%06d' "$i")
    out_file="${TEMP_RESULTS_DIR}/${padded_idx}.out"
    missing_file="${TEMP_RESULTS_DIR}/${padded_idx}.missing"
    [ -f "$out_file" ] && cat "$out_file"
    [ -f "$missing_file" ] && cat "$missing_file" >> "$TEMP_MISSING"
done

echo ""
echo "=========================================="
MISSING_COUNT=$(wc -l < "$TEMP_MISSING" | tr -d ' ')
echo "Images missing amd64/arm64: $MISSING_COUNT"

if [ "$MISSING_COUNT" -gt 0 ]; then
    echo ""
    echo "Missing multi-arch support:"
    cat "$TEMP_MISSING"
    exit 1
fi

if [ "$worker_failed" -ne 0 ]; then
    echo "ERROR: One or more image check workers failed unexpectedly" >&2
    exit 1
fi
