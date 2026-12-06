// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

// +k8s:deepcopy-gen=package
// +groupName=uds.dev

// Package v1alpha1 represents the Package and ClusterConfig APIs installed by UDS Core.
// Decode Package wire data with a Kubernetes JSON serializer to preserve explicit
// null scalars. The v0.35 unstructured converter treats those inputs as absent.
package v1alpha1
