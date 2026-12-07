// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package v1alpha1

import "encoding/json"

type scalarPresence uint8

const (
	scalarMissing scalarPresence = iota
	scalarNull
	scalarPresent
)

// IsZero reports whether the field is absent. The JSON omitzero option uses it.
func (s scalarPresence) IsZero() bool { return s == scalarMissing }

// IsNull reports whether the field was explicitly set to JSON null.
func (s scalarPresence) IsNull() bool { return s == scalarNull }

// NullableInt64 represents an optional integer that also accepts JSON null.
// Its zero value is absent. Use it as a value field with a json omitzero tag.
type NullableInt64 struct {
	scalarPresence
	value int64
}

// Set stores an integer, including zero.
func (v *NullableInt64) Set(value int64) { *v = NullableInt64{scalarPresent, value} }

// SetNull sets the field to JSON null.
func (v *NullableInt64) SetNull() { *v = NullableInt64{scalarPresence: scalarNull} }

// Unset removes the field.
func (v *NullableInt64) Unset() { *v = NullableInt64{} }

// Get returns the integer and whether it is present.
func (v NullableInt64) Get() (int64, bool) { return v.value, v.scalarPresence == scalarPresent }

func (v NullableInt64) MarshalJSON() ([]byte, error) {
	return marshalScalar(v.scalarPresence, v.value)
}

func (v *NullableInt64) UnmarshalJSON(data []byte) error {
	return unmarshalScalar(data, &v.scalarPresence, &v.value)
}

// NullableBool represents an optional boolean that also accepts JSON null.
// Its zero value is absent. Use it as a value field with a json omitzero tag.
type NullableBool struct {
	scalarPresence
	value bool
}

// Set stores a boolean, including false.
func (v *NullableBool) Set(value bool) { *v = NullableBool{scalarPresent, value} }

// SetNull sets the field to JSON null.
func (v *NullableBool) SetNull() { *v = NullableBool{scalarPresence: scalarNull} }

// Unset removes the field.
func (v *NullableBool) Unset() { *v = NullableBool{} }

// Get returns the boolean and whether it is present.
func (v NullableBool) Get() (bool, bool) { return v.value, v.scalarPresence == scalarPresent }

func (v NullableBool) MarshalJSON() ([]byte, error) {
	return marshalScalar(v.scalarPresence, v.value)
}

func (v *NullableBool) UnmarshalJSON(data []byte) error {
	return unmarshalScalar(data, &v.scalarPresence, &v.value)
}

func marshalScalar[T int64 | bool](state scalarPresence, value T) ([]byte, error) {
	if state != scalarPresent {
		return []byte("null"), nil
	}
	return json.Marshal(value)
}

func unmarshalScalar[T int64 | bool](data []byte, state *scalarPresence, value *T) error {
	var next *T
	if err := json.Unmarshal(data, &next); err != nil {
		return err
	}
	if next == nil {
		var zero T
		*state, *value = scalarNull, zero
	} else {
		*state, *value = scalarPresent, *next
	}
	return nil
}
