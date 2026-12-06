// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

// Package utils provides shared utility functions for the UDS controller.
package utils

import (
	"regexp"
	"strings"
)

var (
	nonAlphaNum      = regexp.MustCompile(`[^a-z0-9]+`)
	leadingNonAlpha  = regexp.MustCompile(`^[^a-z]+`)
	trailingNonAlpha = regexp.MustCompile(`[^a-z]+$`)
)

// SanitizeResourceName mirrors the TypeScript sanitizeResourceName:
// lowercase, replace non-alphanumeric with '-', truncate to 250, strip
// leading/trailing non-letter characters.
func SanitizeResourceName(name string) string {
	name = strings.ToLower(name)
	name = nonAlphaNum.ReplaceAllString(name, "-")
	if len(name) > 250 {
		name = name[:250]
	}
	name = leadingNonAlpha.ReplaceAllString(name, "")
	name = trailingNonAlpha.ReplaceAllString(name, "")
	return name
}
