// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

// Package utils provides shared utility functions for the UDS controller.
package utils

import (
	"fmt"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	udstypes "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
)

// GetOwnerRef creates an owner reference slice pointing to the given UDSPackage.
// TypeMeta fields (APIVersion/Kind) are stripped by the Kubernetes API machinery
// when objects are retrieved via typed clients, so they are derived from the
// package's registered SchemeGroupVersion and kind name.
func GetOwnerRef(pkg *udstypes.UDSPackage) []metav1.OwnerReference {
	return []metav1.OwnerReference{
		{
			APIVersion: udstypes.SchemeGroupVersion.String(),
			Kind:       "Package",
			Name:       pkg.Name,
			UID:        pkg.UID,
		},
	}
}

// PkgGeneration returns the generation as a string for use in labels.
func PkgGeneration(pkg *udstypes.UDSPackage) string {
	return fmt.Sprintf("%d", pkg.Generation)
}

// StandardLabels returns the standard uds labels applied to owned resources.
func StandardLabels(pkgName, generation string) map[string]string {
	return map[string]string{
		"uds/package":    pkgName,
		"uds/generation": generation,
	}
}
