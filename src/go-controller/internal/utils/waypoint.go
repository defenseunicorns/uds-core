// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
package utils

import (
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/hostauth"
	"k8s.io/apimachinery/pkg/util/validation"
)

func WaypointName(clientID string) string {
	// Valid host client IDs may begin or end in digits. Keep them intact.
	if len(validation.IsDNS1123Label(clientID)) != 0 {
		clientID = SanitizeResourceName(clientID)
	}
	return hostauth.WaypointName(clientID)
}
