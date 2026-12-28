// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package nativeadmission

import "testing"

func TestEmbeddedPolicyContract(t *testing.T) {
	first, err := Contract()
	if err != nil || len(first) != 24 {
		t.Fatal("incomplete native policy and binding contract", len(first), err)
	}
	first[0].Spec["failurePolicy"] = "Ignore"
	second, err := Contract()
	if err != nil || second[0].Spec["failurePolicy"] != "Fail" {
		t.Fatal("caller mutated the compiled policy authority", err)
	}
}
