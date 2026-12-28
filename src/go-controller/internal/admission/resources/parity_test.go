// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package resources

import (
	"encoding/json"
	"os"
	"testing"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/hostauth"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func TestPinnedPackageValidatorParity(t *testing.T) {
	replayPackages(t, "testdata/package-parity.json", "129d6e4a1928ce2b10ba6c5c8b5a0e7350f4053c", 140)
}

func TestCore120PackageValidatorParity(t *testing.T) {
	path := os.Getenv("UDS_CORE_120_PACKAGES")
	if path == "" {
		t.Skip("requires the Package and Service fixtures captured from Core 1.20")
	}
	replayPackages(t, path, "6294c5fdc1bdd9f9e20488d4a2a51a3d447cfa8c", 161)
}

func replayPackages(t *testing.T, path, revision string, count int) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		SourceRevision string `json:"sourceRevision"`
		Cases          []struct {
			Name     string           `json:"name"`
			Old      json.RawMessage  `json:"old"`
			Object   json.RawMessage  `json:"object"`
			Existing json.RawMessage  `json:"existing"`
			Services []corev1.Service `json:"services"`
			Config   struct {
				Domain             string `json:"domain"`
				AdminDomain        string `json:"adminDomain"`
				AllowPublicClients bool   `json:"allowPublicClients"`
			} `json:"config"`
			Allowed *bool  `json:"allowed"`
			Message string `json:"message"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	if fixture.SourceRevision != revision || len(fixture.Cases) != count {
		t.Fatalf("incomplete or unpinned reference: %s, %d cases", fixture.SourceRevision, len(fixture.Cases))
	}
	for _, test := range fixture.Cases {
		t.Run(test.Name, func(t *testing.T) {
			if test.Allowed == nil {
				t.Fatal("reference did not produce an admission decision")
			}
			object, err := Decode(test.Object)
			if err != nil {
				t.Fatal(err)
			}
			existing, err := decodeExisting(test.Existing)
			if err != nil {
				t.Fatal(err)
			}
			old, _ := Decode(test.Old)
			message := ValidatePackage(object, old, existing, Config{
				Domain:             test.Config.Domain,
				AdminDomain:        test.Config.AdminDomain,
				AllowPublicClients: test.Config.AllowPublicClients,
				CheckHostServices: func(pkg *api.UDSPackage) error {
					client := fake.NewClientset()
					for i := range test.Services {
						svc := test.Services[i].DeepCopy()
						svc.Namespace = pkg.Namespace
						if err := client.Tracker().Add(svc); err != nil {
							t.Fatal(err)
						}
					}
					return hostauth.CheckHostServices(t.Context(), client.CoreV1(), pkg)
				},
			})
			if (message == "") != *test.Allowed || message != test.Message {
				t.Errorf("decision mismatch: Go %q; reference allowed=%t, %q", message, *test.Allowed, test.Message)
			}
		})
	}
}
