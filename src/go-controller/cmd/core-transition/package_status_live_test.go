// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package main

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	udsclient "github.com/defenseunicorns/uds-core/src/go-controller/client/clientset/versioned"
	jsonpatch "gopkg.in/evanphx/json-patch.v4"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/wait"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/clientcmd"
	"sigs.k8s.io/yaml"
)

func TestLiveStoredPackageStatusBeforeDrain(t *testing.T) {
	kubeconfig := os.Getenv("UDS_API_TEST_KUBECONFIG")
	if kubeconfig == "" {
		t.Skip("requires a marked, empty, disposable k3d cluster")
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	cfg, err := clientcmd.BuildConfigFromFlags("", kubeconfig)
	check(err)
	kube, err := kubernetes.NewForConfig(cfg)
	check(err)
	dyn, err := dynamic.NewForConfig(cfg)
	check(err)
	crds := dyn.Resource(schema.GroupVersionResource{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"})

	// The drain helper scans every Package and can stop Core's Pepr watcher.
	// Check the node marker and existing installations before the first write.
	nodes, err := kube.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	check(err)
	if len(nodes.Items) != 1 || !strings.HasPrefix(nodes.Items[0].Name, "k3d-") || nodes.Items[0].Labels["uds.dev/disposable-status-test"] != "true" {
		t.Fatal("refusing to use a cluster without the dedicated k3d test node")
	}
	for _, namespace := range []string{"pepr-system", "uds-system", "uds-policy-exemptions"} {
		_, err := kube.CoreV1().Namespaces().Get(ctx, namespace, metav1.GetOptions{})
		if err == nil {
			t.Fatalf("refusing existing Core namespace %s", namespace)
		}
		if !apierrors.IsNotFound(err) {
			t.Fatal(err)
		}
	}
	existing, err := crds.List(ctx, metav1.ListOptions{})
	check(err)
	for _, crd := range existing.Items {
		group, _, err := unstructured.NestedString(crd.Object, "spec", "group")
		check(err)
		if slices.Contains([]string{"uds.dev", "policy.uds.dev", "pepr.dev"}, group) {
			t.Fatalf("refusing existing CRD %s", crd.GetName())
		}
	}

	// Change only the historical field's item schema. Restore the exact shipped
	// CRD afterward, leaving the existing Package in etcd throughout.
	shipped, err := os.ReadFile("../../../uds-api/chart/templates/packages.uds.dev.yaml")
	check(err)
	currentJSON, err := yaml.YAMLToJSON(shipped)
	check(err)
	var current, old unstructured.Unstructured
	check(json.Unmarshal(currentJSON, &current))
	toStrings, err := jsonpatch.DecodePatch([]byte(`[{"op":"replace","path":"/spec/versions/0/schema/openAPIV3Schema/properties/status/properties/authserviceClients/items","value":{"type":"string"}}]`))
	check(err)
	oldJSON, err := toStrings.Apply(currentJSON)
	check(err)
	check(json.Unmarshal(oldJSON, &old))
	installed, err := crds.Create(ctx, &old, metav1.CreateOptions{})
	check(err)
	packages := dyn.Resource(schema.GroupVersionResource{Group: "uds.dev", Version: "v1alpha1", Resource: "packages"}).Namespace("default")
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 30*time.Second)
		defer stop()
		uid := installed.GetUID()
		if err := crds.Delete(cleanup, installed.GetName(), metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid}}); err != nil {
			t.Error(err)
			return
		}
		if err := wait.PollUntilContextCancel(cleanup, 100*time.Millisecond, true, func(ctx context.Context) (bool, error) {
			_, err := crds.Get(ctx, installed.GetName(), metav1.GetOptions{})
			if apierrors.IsNotFound(err) {
				return true, nil
			}
			return false, err
		}); err != nil {
			t.Error(err)
		}
	})
	check(wait.PollUntilContextCancel(ctx, 100*time.Millisecond, true, func(ctx context.Context) (bool, error) {
		_, err := packages.List(ctx, metav1.ListOptions{})
		if apierrors.IsNotFound(err) {
			return false, nil
		}
		return err == nil, err
	}))
	const finalizer = "pepr.dev/finalizer"
	const name = "legacy-authservice-status"
	pkg, err := packages.Create(ctx, &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "uds.dev/v1alpha1", "kind": "Package",
		"metadata": map[string]any{"name": name, "finalizers": []any{finalizer}},
		"spec": map[string]any{"sso": []any{
			map[string]any{"clientId": "selected", "name": "Selected", "enableAuthserviceSelector": map[string]any{"app": "old"}},
			map[string]any{"clientId": "no-selector", "name": "No selector"},
		}},
	}}, metav1.CreateOptions{})
	check(err)
	uid := pkg.GetUID()
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		patch, err := json.Marshal([]object{{"op": "test", "path": "/metadata/uid", "value": uid}, {"op": "remove", "path": "/metadata/finalizers"}})
		if err == nil {
			_, err = packages.Patch(cleanup, name, types.JSONPatchType, patch, metav1.PatchOptions{})
		}
		if err != nil && !apierrors.IsNotFound(err) {
			t.Error(err)
		}
	})
	pkg.Object["status"] = map[string]any{
		"phase": "Removing", "authserviceClients": []any{"selected", "no-selector", "removed-from-spec"},
		"ssoClients": []any{"selected", "removed-from-spec"},
	}
	_, err = packages.UpdateStatus(ctx, pkg, metav1.UpdateOptions{})
	check(err)
	check(packages.Delete(ctx, name, metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid}}))
	restore, err := json.Marshal([]object{
		{"op": "test", "path": "/metadata/uid", "value": installed.GetUID()},
		{"op": "replace", "path": "/spec", "value": current.Object["spec"]},
	})
	check(err)
	_, err = crds.Patch(ctx, installed.GetName(), types.JSONPatchType, restore, metav1.PatchOptions{})
	check(err)

	// A new-format dry run succeeds only after the apiserver serves the new
	// schema. It must leave the actual terminating Package and journal intact.
	check(wait.PollUntilContextCancel(ctx, 100*time.Millisecond, true, func(ctx context.Context) (bool, error) {
		patch := []byte(`[{"op":"replace","path":"/status/authserviceClients","value":[{"clientId":"dry-run"}]}]`)
		_, err := packages.Patch(ctx, name, types.JSONPatchType, patch, metav1.PatchOptions{DryRun: []string{metav1.DryRunAll}}, "status")
		if apierrors.IsInvalid(err) {
			return false, nil
		}
		return err == nil, err
	}))
	before, err := packages.Get(ctx, name, metav1.GetOptions{})
	check(err)
	oldIDs, _, err := unstructured.NestedStringSlice(before.Object, "status", "authserviceClients")
	check(err)
	if !slices.Equal(oldIDs, []string{"selected", "no-selector", "removed-from-spec"}) || before.GetDeletionTimestamp() == nil {
		t.Fatalf("terminating fixture did not retain its stored legacy status: %v", oldIDs)
	}
	client, err := udsclient.NewForConfig(cfg)
	check(err)
	typed := client.UdsV1alpha1().UDSPackages("default")
	if _, err := typed.Get(ctx, name, metav1.GetOptions{}); err == nil || !strings.Contains(err.Error(), "cannot unmarshal string") {
		t.Fatalf("expected legacy strings to reject typed decoding, got %v", err)
	}

	t.Logf("terminating Package %s retained the historical string array under the current CRD", uid)
	args := []string{"--phase", "drain", "--kubeconfig", kubeconfig}
	check(Run(ctx, args))
	normalized, err := typed.Get(ctx, name, metav1.GetOptions{})
	check(err)
	want := []api.AuthserviceClient{
		{ClientID: "selected", Selector: map[string]string{"app": "old"}},
		{ClientID: "no-selector", Selector: map[string]string{}},
		{ClientID: "removed-from-spec", Selector: map[string]string{}},
	}
	if normalized.UID != uid || !normalized.DeletionTimestamp.Equal(before.GetDeletionTimestamp()) || !slices.Equal(normalized.Finalizers, []string{finalizer}) ||
		normalized.Status == nil || !reflect.DeepEqual(normalized.Status.AuthserviceClients, want) ||
		!slices.Equal(normalized.Status.SsoClients, []string{"selected", "removed-from-spec"}) || normalized.Status.Phase == nil || *normalized.Status.Phase != api.PhaseRemoving {
		t.Fatalf("Package metadata or cleanup journal changed unexpectedly: UID %s, finalizers %v, status %+v", normalized.UID, normalized.Finalizers, normalized.Status)
	}
	check(Run(ctx, args))
	retried, err := typed.Get(ctx, name, metav1.GetOptions{})
	check(err)
	if retried.ResourceVersion != normalized.ResourceVersion {
		t.Fatalf("rerun wrote to a normalized Package: %s -> %s", normalized.ResourceVersion, retried.ResourceVersion)
	}
	t.Logf("typed status retained the cleanup journal; rerunning drain preserved resourceVersion %s", retried.ResourceVersion)
}
