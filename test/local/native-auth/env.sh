#!/usr/bin/env bash
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
# Source from Bash. Keep local validation away from any default Kubernetes context.
_native_auth_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
export KUBECONFIG="${CORE783_KUBECONFIG:-$(dirname "$_native_auth_root")/uds-core-core783/build/repro/kubeconfig}"
if [[ ! -f "$KUBECONFIG" || "$(kubectl config current-context)" != k3d-core783-clone ]]; then
  echo 'Native-auth validation requires the disposable k3d-core783-clone kubeconfig.' >&2
  unset _native_auth_root
  return 1
fi
export DOCKER_CONTEXT=colima
unset _native_auth_root
