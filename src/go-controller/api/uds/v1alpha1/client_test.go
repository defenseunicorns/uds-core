// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package v1alpha1_test

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	clientset "github.com/defenseunicorns/uds-core/src/go-controller/client/clientset/versioned"
	"github.com/defenseunicorns/uds-core/src/go-controller/client/clientset/versioned/fake"
	informers "github.com/defenseunicorns/uds-core/src/go-controller/client/informers/externalversions"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
	ktesting "k8s.io/client-go/testing"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(request *http.Request) (*http.Response, error) { return f(request) }

func TestClientsUseInstalledResourcesAndKinds(t *testing.T) {
	ctx := context.Background()
	const pkgList = `{"apiVersion":"uds.dev/v1alpha1","kind":"PackageList","items":[{"metadata":{"name":"app","namespace":"apps"}}]}`
	const cfg = `{"apiVersion":"uds.dev/v1alpha1","kind":"ClusterConfig","metadata":{"name":"uds-cluster-config"},"spec":{"expose":{"domain":"uds.dev"},"policy":{"allowAllNsExemptions":false}}}`
	client, err := clientset.NewForConfig(&rest.Config{
		Host: "https://kubernetes.test",
		Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
			var response string
			switch r.URL.Path {
			case "/apis/uds.dev/v1alpha1/namespaces/apps/packages":
				response = pkgList
			case "/apis/uds.dev/v1alpha1/clusterconfig/uds-cluster-config":
				response = cfg
			default:
				t.Fatalf("unexpected path %s", r.URL.Path)
			}
			return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(response))}, nil
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	packages, err := client.UdsV1alpha1().UDSPackages("apps").List(ctx, metav1.ListOptions{})
	if err != nil || len(packages.Items) != 1 || packages.Items[0].Name != "app" || packages.Items[0].Spec != nil {
		t.Fatalf("typed list: %#v, %v", packages, err)
	}
	config, err := client.UdsV1alpha1().ClusterConfig().Get(ctx, "uds-cluster-config", metav1.GetOptions{})
	if err != nil || config.Name != "uds-cluster-config" || config.Status != nil {
		t.Fatalf("cluster-scoped get: %#v, %v", config, err)
	}

	clientFake := fake.NewSimpleClientset(packages.Items[0].DeepCopy())
	list, err := clientFake.UdsV1alpha1().UDSPackages("apps").List(ctx, metav1.ListOptions{})
	if err != nil || len(list.Items) != 1 || list.Items[0].Name != "app" {
		t.Fatalf("fake list: %#v, %v", list, err)
	}
	action := clientFake.Actions()[0].(ktesting.ListActionImpl)
	if action.GetKind() != api.SchemeGroupVersion.WithKind("Package") || action.GetResource() != api.SchemeGroupVersion.WithResource("packages") {
		t.Fatalf("incorrect fake action: %v %v", action.GetKind(), action.GetResource())
	}
	factory := informers.NewSharedInformerFactory(clientFake, 0)
	if _, err := factory.ForResource(api.SchemeGroupVersion.WithResource("packages")); err != nil {
		t.Fatal(err)
	}
	_, err = factory.Uds().V1alpha1().UDSPackages().Lister().UDSPackages("apps").Get("missing")
	status, ok := err.(apierrors.APIStatus)
	if !ok || status.Status().Details.Kind != "package" {
		t.Fatalf("wrong lister error: %v", err)
	}
}
