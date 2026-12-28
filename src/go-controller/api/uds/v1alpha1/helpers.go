// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package v1alpha1

// GetSpec returns the effective spec for reconciliation without adding a spec to the wire object.
func (p *UDSPackage) GetSpec() Spec {
	if p.Spec == nil {
		return Spec{}
	}
	return *p.Spec
}

// GetStatus reads the status journal, which may be absent until the first reconcile.
func (p *UDSPackage) GetStatus() PackageStatus {
	if p.Status == nil {
		return PackageStatus{}
	}
	return *p.Status
}

// GetAllow returns the Allow rules from the Network spec, or nil if Network is nil.
func (s *Spec) GetAllow() []Allow {
	if s == nil || s.Network == nil {
		return nil
	}
	return s.Network.Allow
}

// GetExpose returns the Expose rules from the Network spec, or nil if Network is nil.
func (s *Spec) GetExpose() []Expose {
	if s == nil || s.Network == nil {
		return nil
	}
	return s.Network.Expose
}

// GetServiceMeshMode returns the service mesh mode, defaulting to Ambient.
func (s *Spec) GetServiceMeshMode() Mode {
	if s != nil && s.Network != nil && s.Network.ServiceMesh != nil && s.Network.ServiceMesh.Mode != nil {
		return *s.Network.ServiceMesh.Mode
	}
	return Ambient
}
