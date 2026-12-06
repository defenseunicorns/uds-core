// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package v1alpha1

import (
	"encoding/json"
	"testing"
)

type nullableFields struct {
	Count NullableInt64 `json:"count,omitzero"`
	Flag  NullableBool  `json:"flag,omitzero"`
}

func TestNullableFieldsRoundTrip(t *testing.T) {
	for _, wire := range []string{
		`{}`,
		`{"count":null,"flag":null}`,
		`{"count":0,"flag":false}`,
		`{"count":-9223372036854775808,"flag":true}`,
		`{"count":9223372036854775807}`,
		`{"flag":false}`,
	} {
		t.Run(wire, func(t *testing.T) {
			var fields nullableFields
			if err := json.Unmarshal([]byte(wire), &fields); err != nil {
				t.Fatal(err)
			}
			got, err := json.Marshal(fields)
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != wire {
				t.Fatalf("round trip produced %s, want %s", got, wire)
			}
		})
	}
}

func TestNullableFieldsMutateIndependently(t *testing.T) {
	var original nullableFields
	if !original.Count.IsZero() || !original.Flag.IsZero() || original.Count.IsNull() || original.Flag.IsNull() {
		t.Fatal("new fields must be absent")
	}
	original.Count.Set(0)
	original.Flag.Set(false)
	if got, ok := original.Count.Get(); !ok || got != 0 {
		t.Fatalf("explicit zero returned %d, %t", got, ok)
	}
	if got, ok := original.Flag.Get(); !ok || got {
		t.Fatalf("explicit false returned %t, %t", got, ok)
	}
	fields := original
	fields.Count.SetNull()
	fields.Flag.SetNull()
	if !fields.Count.IsNull() || !fields.Flag.IsNull() || fields.Count.IsZero() || fields.Flag.IsZero() {
		t.Fatal("explicit null must be present")
	}
	if _, ok := fields.Count.Get(); ok {
		t.Fatal("null must not have an integer value")
	}
	if _, ok := fields.Flag.Get(); ok {
		t.Fatal("null must not have a boolean value")
	}
	fields.Count.Unset()
	fields.Flag.Unset()
	if fields != (nullableFields{}) || original.Count.IsZero() || original.Count.IsNull() || original.Flag.IsZero() || original.Flag.IsNull() {
		t.Fatal("unsetting a copy must leave the original values present")
	}
}

func TestNullableFieldsRejectInvalidValuesWithoutMutation(t *testing.T) {
	var fields nullableFields
	fields.Count.Set(7)
	fields.Flag.Set(true)
	original := fields
	for _, data := range []string{`"7"`, `true`, `1.5`, `9223372036854775808`, `[]`, `{}`, `null false`} {
		if err := fields.Count.UnmarshalJSON([]byte(data)); err == nil || fields != original {
			t.Fatalf("integer accepted %s or changed after failed decoding", data)
		}
	}
	for _, data := range []string{`"true"`, `1`, `[]`, `{}`, `false true`} {
		if err := fields.Flag.UnmarshalJSON([]byte(data)); err == nil || fields != original {
			t.Fatalf("boolean accepted %s or changed after failed decoding", data)
		}
	}
}
