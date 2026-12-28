// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package v1alpha1_test

import (
	"encoding/json"
	"reflect"
	"testing"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/serializer"
)

func codecsForTest(t *testing.T) serializer.CodecFactory {
	t.Helper()
	scheme := runtime.NewScheme()
	if err := api.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	return serializer.NewCodecFactory(scheme)
}

func TestInstalledKinds(t *testing.T) {
	codecs := codecsForTest(t)
	for _, tc := range []struct {
		kind string
		obj  runtime.Object
	}{
		{"Package", &api.UDSPackage{}},
		{"PackageList", &api.UDSPackageList{}},
		{"ClusterConfig", &api.ClusterConfig{}},
		{"ClusterConfigList", &api.ClusterConfigList{}},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			wire, err := runtime.Encode(codecs.LegacyCodec(api.SchemeGroupVersion), tc.obj)
			if err != nil {
				t.Fatal(err)
			}
			var meta metav1.TypeMeta
			if err := json.Unmarshal(wire, &meta); err != nil {
				t.Fatal(err)
			}
			if meta.APIVersion != "uds.dev/v1alpha1" || meta.Kind != tc.kind {
				t.Fatalf("wire type is %s %s, want uds.dev/v1alpha1 %s", meta.APIVersion, meta.Kind, tc.kind)
			}
			decoded, gvk, err := codecs.UniversalDeserializer().Decode(wire, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			if *gvk != api.SchemeGroupVersion.WithKind(tc.kind) || reflect.TypeOf(decoded) != reflect.TypeOf(tc.obj) {
				t.Fatalf("decoded %s into %T, want %s into %T", gvk, decoded, tc.kind, tc.obj)
			}
		})
	}
}

const packageFixture = `{
	"apiVersion":"uds.dev/v1alpha1","kind":"Package",
	"metadata":{"name":"echo","namespace":"apps","uid":"pkg-id","resourceVersion":"42","generation":7,
		"creationTimestamp":"2026-01-05T00:00:00Z","labels":{"app":"echo"},"finalizers":["pepr.dev/finalizer"]},
	"spec":{"network":{"expose":[{"protocol":"UDP","service":"echo","port":8053}]},
		"sso":[{"clientId":"wide","name":"Wide","enableAuthserviceSelector":{}},{"clientId":"plain","name":"Plain"},
			{"clientId":"hosted","name":"Hosted","authservice":{"host":{"exposeHost":"echo","forwardToken":false,
				"excludedRoutes":[{"name":"api","methods":["POST"],"path":{"prefix":"/api/"}}]}}}]},
	"status":{"phase":"Ready","observedGeneration":7,"ssoClients":["wide","plain"],
		"conditions":[{"type":"Ready","status":"True","lastTransitionTime":"2026-01-05T09:08:07.654Z",
			"reason":"Reconciled","message":"Package is ready"}],
		"authserviceClients":[{"clientId":"wide","selector":{"app":"echo"}}]}
}`

const clusterConfigFixture = `{
	"apiVersion":"uds.dev/v1alpha1","kind":"ClusterConfig",
	"metadata":{"name":"uds-cluster-config","uid":"cfg-id","resourceVersion":"23","generation":4,
		"creationTimestamp":"2026-01-05T00:00:00Z"},
	"spec":{"expose":{"domain":"uds.dev"},"policy":{"allowAllNsExemptions":false},
		"networking":{"kubeNodeCIDRs":["192.0.2.0/24"]}},
	"status":{"phase":"Ready","observedGeneration":4}
}`

func TestExistingResourcesRoundTrip(t *testing.T) {
	codecs := codecsForTest(t)
	const meta = `"metadata":{"name":"minimal","creationTimestamp":"2026-01-05T00:00:00Z"}`
	const pkg = `{"apiVersion":"uds.dev/v1alpha1","kind":"Package",` + meta
	const cfg = `{"apiVersion":"uds.dev/v1alpha1","kind":"ClusterConfig",` + meta +
		`,"spec":{"expose":{"domain":"uds.dev"},"policy":{"allowAllNsExemptions":false}}`
	packageRoute := func(corsPolicy, retries, status string) string {
		return pkg + `,"spec":{"network":{"expose":[{
			"service":"echo","port":8053.5,"advancedHTTP":{
				"corsPolicy":` + corsPolicy + `,"retries":` + retries + `
			}}]}},"status":` + status + `}`
	}
	for _, tc := range []struct{ name, fixture string }{
		{"existing Package", packageFixture},
		{"existing ClusterConfig", clusterConfigFixture},
		{"Package without nullable fields", packageRoute(`{}`, `{}`, `{}`)},
		{"Package with explicit nulls", packageRoute(
			`{"allowCredentials":null}`, `{"retryIgnorePreviousHosts":null,"retryRemoteLocalities":null}`, `{"retryAttempt":null}`,
		)},
		{"Package with explicit false and zero", packageRoute(
			`{"allowCredentials":false}`, `{"retryIgnorePreviousHosts":false,"retryRemoteLocalities":false}`, `{"retryAttempt":0}`,
		)},
		{"Package without spec or status", pkg + `}`},
		{"Package with empty spec only", pkg + `,"spec":{}}`},
		{"Package with empty status only", pkg + `,"status":{}}`},
		{"Package with empty spec and status", pkg + `,"spec":{},"status":{}}`},
		{"ClusterConfig without status", cfg + `}`},
		{"ClusterConfig with empty status", cfg + `,"status":{}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			obj, _, err := codecs.UniversalDeserializer().Decode([]byte(tc.fixture), nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			wire, err := runtime.Encode(codecs.LegacyCodec(api.SchemeGroupVersion), obj.DeepCopyObject())
			if err != nil {
				t.Fatal(err)
			}
			var want, got map[string]any
			if err := json.Unmarshal([]byte(tc.fixture), &want); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(wire, &got); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("wire fields changed across a typed round trip:\nwant %s\n got %s", tc.fixture, wire)
			}
		})
	}
}

func TestListDeepCopiesIsolateTheirItems(t *testing.T) {
	var pkg api.UDSPackage
	if err := json.Unmarshal([]byte(packageFixture), &pkg); err != nil {
		t.Fatal(err)
	}
	packages := &api.UDSPackageList{Items: []api.UDSPackage{pkg}}
	copied := packages.DeepCopyObject().(*api.UDSPackageList)
	if !reflect.DeepEqual(copied, packages) {
		t.Fatal("PackageList deep copy changed item contents")
	}
	changed := &copied.Items[0]
	changed.Labels["app"] = "other"
	*changed.Spec.Network.Expose[0].Port = 53
	changed.Status.AuthserviceClients[0].Selector["app"] = "other"
	original := packages.Items[0]
	if original.Labels["app"] != "echo" || *original.Spec.Network.Expose[0].Port != 8053 || original.Status.AuthserviceClients[0].Selector["app"] != "echo" {
		t.Fatal("changing PackageList copy modified the original item's metadata, spec, or status")
	}

	var cfg api.ClusterConfig
	if err := json.Unmarshal([]byte(clusterConfigFixture), &cfg); err != nil {
		t.Fatal(err)
	}
	configs := &api.ClusterConfigList{Items: []api.ClusterConfig{cfg}}
	copyConfigs := configs.DeepCopyObject().(*api.ClusterConfigList)
	if !reflect.DeepEqual(copyConfigs, configs) {
		t.Fatal("ClusterConfigList deep copy changed item contents")
	}
	copyConfigs.Items[0].Spec.Networking.KubeNodeCIDRs[0] = "198.51.100.0/24"
	*copyConfigs.Items[0].Status.ObservedGeneration = 5
	if configs.Items[0].Spec.Networking.KubeNodeCIDRs[0] != "192.0.2.0/24" || *configs.Items[0].Status.ObservedGeneration != 4 {
		t.Fatal("changing ClusterConfigList copy modified the original item's spec or status")
	}
}
