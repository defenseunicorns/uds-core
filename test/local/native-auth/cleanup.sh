#!/usr/bin/env bash
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
set -euo pipefail
# These names belong to this disposable reproduction. No default Kubernetes context is used.
export DOCKER_CONTEXT=colima
for container in core783-native-runner core783-native-dind; do
  if docker inspect "$container" >/dev/null 2>&1; then
    docker rm -f "$container"
  fi
done
k3d cluster delete core783-clone core783-packaged
