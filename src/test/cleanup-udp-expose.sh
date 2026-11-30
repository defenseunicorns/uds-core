#!/usr/bin/env bash
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

set -euo pipefail

# Keep discovery and retry output private to this cleanup invocation. In particular,
# a restarting API must not leave stale discovery in the user's kubectl cache.
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT

retry_kubectl() {
  local attempt status cache_dir delay=2
  for attempt in 1 2 3 4 5; do
    cache_dir=$(mktemp -d "$work_dir/cache.XXXXXX")
    if uds zarf tools kubectl --cache-dir="$cache_dir" --request-timeout=15s "$@" \
      >"$work_dir/stdout" 2>"$work_dir/stderr"; then
      cat "$work_dir/stderr" >&2
      cat "$work_dir/stdout"
      return 0
    else
      status=$?
    fi
    cat "$work_dir/stdout" "$work_dir/stderr" >&2

    # Authorization errors and finalizer timeouts require intervention. Only
    # transport, temporary API, and discovery failures for known types may retry.
    if grep -Eiq 'Forbidden|Unauthorized|timed out waiting for the condition' "$work_dir/stderr" "$work_dir/stdout"; then
      return "$status"
    fi
    if ! grep -Eiq "(^|[[:space:]])EOF([[:space:]]|$)|connection.*refused|connection reset by peer|ServiceUnavailable|TooManyRequests|InternalError|server is currently unable|TLS handshake timeout|i/o timeout|context deadline exceeded|Client.Timeout|server doesn't have a resource type|couldn't get current server API group list" "$work_dir/stderr" "$work_dir/stdout"; then
      return "$status"
    fi
    if [[ "$attempt" == 5 ]]; then
      echo 'UDP cleanup exhausted temporary API/discovery failure retries.' >&2
      return "$status"
    fi
    echo "Temporary API/discovery failure; retrying in ${delay}s (attempt $attempt/5)." >&2
    sleep "$delay"
    delay=$((delay * 2))
    if ((delay > 10)); then delay=10; fi
  done
}

retry_kubectl get --raw=/readyz >/dev/null

# --ignore-not-found returns an empty successful response only for absence;
# API failures must propagate instead of being mistaken for a missing CRD.
packages_crd=$(retry_kubectl get crd packages.uds.dev --ignore-not-found -o name)
if [[ -n "$packages_crd" ]]; then
  retry_kubectl delete package.uds.dev curl-pkg-udp-server -n curl-ns-udp-server --ignore-not-found --wait=true --timeout=2m
  retry_kubectl delete package.uds.dev curl-pkg-udp-allow -n curl-ns-udp-allow --ignore-not-found --wait=true --timeout=2m
else
  echo 'UDS Package CRD is not installed; skipping UDP test Package cleanup.'
fi

gateway_crd=$(retry_kubectl get crd gateways.gateway.networking.k8s.io --ignore-not-found -o name)
if [[ -n "$gateway_crd" ]]; then
  gateway=$(retry_kubectl get gateway.gateway.networking.k8s.io envoy-default-gateway -n envoy-default-gateway --ignore-not-found -o name)
  if [[ -n "$gateway" ]]; then
    retry_kubectl wait --for=delete "$gateway" -n envoy-default-gateway --timeout=5m
  fi
else
  echo 'Gateway API CRD is not installed; skipping UDP Gateway wait.'
fi
