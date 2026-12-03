#!/bin/sh
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

# Exercise the real Docker CLI while modeling a daemon without shared host paths
# or a host-gateway override. This is not a Colima or OrbStack emulator.
set -eu
for argument in "$@"; do
  case "$argument" in
    --mount|--mount=*|--volume|--volume=*|-v|-v?*|--add-host|--add-host=*)
      echo "Container check must not require host mounts or host-gateway overrides" >&2
      exit 64
      ;;
  esac
done
exec "$REAL_DOCKER" "$@"
