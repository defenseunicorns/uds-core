// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package webhook

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/defenseunicorns/uds-core/src/go-controller/internal/store"
	admissionv1 "k8s.io/api/admission/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
)

func hostPackage(t *testing.T) *unstructured.Unstructured {
	t.Helper()
	var pkg unstructured.Unstructured
	if err := json.Unmarshal([]byte(`{
        "apiVersion":"uds.dev/v1alpha1","kind":"Package",
        "metadata":{"name":"app","namespace":"apps","uid":"owner","generation":1},
        "spec":{
            "network":{"expose":[{"host":"app","service":"workload","port":80,"selector":{"app":"demo"}}]},
            "sso":[{"name":"Browser","clientId":"browser2","authservice":{"host":{"exposeHost":"app"}}}]
        },
        "status":{"observedGeneration":1,"phase":"Ready",
            "authserviceClients":[{"clientId":"browser2","selector":{"app":"demo","release":"blue"}}]}
    }`), &pkg); err != nil {
		t.Fatal(err)
	}
	return &pkg
}

func hostServiceHandler(t *testing.T, ns *corev1.Namespace, objects ...runtime.Object) http.HandlerFunc {
	t.Helper()
	kinds := map[schema.GroupVersionResource]string{
		{Group: "uds.dev", Version: "v1alpha1", Resource: "packages"}:              "PackageList",
		{Group: "networking.istio.io", Version: "v1", Resource: "virtualservices"}: "VirtualServiceList",
	}
	dynamicClient := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), kinds, objects...)
	return ValidateResources(topologyInformer(t, nil), fake.NewClientset(ns).CoreV1(), dynamicClient)
}

func TestProtectedServiceAdmission(t *testing.T) {
	pkg := hostPackage(t)
	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "apps"}}
	handler := hostServiceHandler(t, ns, pkg)
	blue := guardObject("Service", "demo")
	blue["spec"].(map[string]any)["selector"].(map[string]any)["release"] = "blue"
	green := cloneMap(blue)
	green["spec"].(map[string]any)["selector"].(map[string]any)["release"] = "green"
	if result := guardAdmission(t, handler, "Service", admissionv1.Create, "tenant", blue, nil); !result.Allowed {
		t.Fatal(result.Result)
	}
	for _, item := range []struct {
		operation    admissionv1.Operation
		current, old map[string]any
		want         string
	}{
		{admissionv1.Create, green, nil, "selector"},
		{admissionv1.Update, green, blue, "selector"},
		{admissionv1.Delete, nil, blue, "before deleting"},
	} {
		result := guardAdmission(t, handler, "Service", item.operation, "tenant", item.current, item.old)
		if result.Allowed || !strings.Contains(result.Result.Message, item.want) {
			t.Fatalf("%s: %v", item.operation, result.Result)
		}
	}
	now := metav1.Now()
	ns.DeletionTimestamp = &now
	if result := guardAdmission(t, hostServiceHandler(t, ns, pkg), "Service", admissionv1.Delete, "tenant", nil, blue); !result.Allowed {
		t.Fatal(result.Result)
	}
	// A metadata-only update must not depend on the API while the mesh is restarting.
	changed := cloneMap(blue)
	changed["metadata"].(map[string]any)["labels"] = map[string]any{"updated": "yes"}
	if result := guardAdmission(t, ValidateResources(nil, nil, nil), "Service", admissionv1.Update, "controller", changed, blue); !result.Allowed {
		t.Fatal(result.Result)
	}
}

func TestServiceAdmissionWaitsForPriorHostRoute(t *testing.T) {
	pkg := hostPackage(t)
	pkg.SetGeneration(2)
	pkg.Object["spec"] = map[string]any{}
	svc := guardObject("Service", "demo")
	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "apps"}}
	var route unstructured.Unstructured
	if err := json.Unmarshal([]byte(`{
        "apiVersion":"networking.istio.io/v1","kind":"VirtualService",
        "metadata":{"namespace":"apps","name":"host","labels":{"uds/package":"app","uds/for":"host-auth"}},
        "spec":{"http":[{"route":[{"destination":{"host":"workload.apps.svc.cluster.local"}}]}]}
    }`), &route); err != nil {
		t.Fatal(err)
	}
	handler := hostServiceHandler(t, ns, pkg, &route)
	if result := guardAdmission(t, handler, "Service", admissionv1.Delete, "tenant", nil, svc); result.Allowed || !strings.Contains(result.Result.Message, "before deleting") {
		t.Fatal(result.Result)
	}
	if result := guardAdmission(t, handler, "Service", admissionv1.Create, "tenant", svc, nil); result.Allowed || !strings.Contains(result.Result.Message, "withdraw") {
		t.Fatal(result.Result)
	}
	if result := guardAdmission(t, hostServiceHandler(t, ns, pkg), "Service", admissionv1.Delete, "tenant", nil, svc); !result.Allowed {
		t.Fatal(result.Result)
	}
}

func TestServiceAdmissionChecksPeerBeforeProtectedServiceExists(t *testing.T) {
	pkg := hostPackage(t)
	network := pkg.Object["spec"].(map[string]any)["network"].(map[string]any)
	exposures := network["expose"].([]any)
	exposures[0].(map[string]any)["service"] = "web"
	network["expose"] = append(exposures, map[string]any{"host": "other", "service": "workload", "selector": map[string]any{"app": "other"}})
	handler := hostServiceHandler(t, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "apps"}}, pkg)
	if result := guardAdmission(t, handler, "Service", admissionv1.Create, "tenant", guardObject("Service", "demo"), nil); result.Allowed || !strings.Contains(result.Result.Message, "Cannot isolate") {
		t.Fatal("accepted a peer overlapping the declared host selector", result.Result)
	}
	if result := guardAdmission(t, handler, "Service", admissionv1.Create, "tenant", guardObject("Service", "other"), nil); !result.Allowed {
		t.Fatal(result.Result)
	}
}

func TestHostWaypointRequiresFullConvergedSelector(t *testing.T) {
	pkg := hostPackage(t)
	ws := store.NewWaypointStore()
	ws.SetForPackage("apps", "owner", []store.WaypointEntry{{Selector: map[string]string{"app": "demo", "release": "blue"}, WaypointName: "browser2-waypoint"}})
	for _, kind := range []string{"Pod", "Service"} {
		handler := topologyHandler(kind, ws, topologyInformer(t, pkg))
		obj := guardObject(kind, "demo")
		if res := guardAdmission(t, handler, kind, admissionv1.Create, "tenant", obj, nil); !res.Allowed || len(res.Patch) != 0 {
			t.Fatalf("%s broader selector received a waypoint: %v", kind, res)
		}
		if kind == "Pod" {
			obj["metadata"].(map[string]any)["labels"].(map[string]any)["release"] = "blue"
		} else {
			obj["spec"].(map[string]any)["selector"].(map[string]any)["release"] = "blue"
		}
		if res := guardAdmission(t, handler, kind, admissionv1.Create, "tenant", obj, nil); !res.Allowed || !strings.Contains(string(res.Patch), "browser2-waypoint") {
			t.Fatalf("%s missing converged waypoint: %v", kind, res)
		}
	}
}
