// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package hostauth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"reflect"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	coreclient "k8s.io/client-go/kubernetes/typed/core/v1"
)

// ValidateService checks live package and route ownership. A Package update may
// remove the desired host before reconciliation has withdrawn its previous route.
func ValidateService(ctx context.Context, kube coreclient.CoreV1Interface, dynamicClient dynamic.Interface, svc, old *corev1.Service, deleting bool) error {
	if deleting && svc.Namespace == "istio-system" && svc.Name == "istiod" {
		return nil
	}
	if !deleting && old != nil && svc.Spec.Type == old.Spec.Type && maps.Equal(svc.Spec.Selector, old.Spec.Selector) && reflect.DeepEqual(svc.Spec.Ports, old.Spec.Ports) {
		return nil
	}
	if svc.Namespace == "" || svc.Name == "" {
		return errors.New("Service admission requires a namespace and name")
	}
	if dynamicClient == nil || kube == nil {
		return errors.New("Service admission client is unavailable")
	}
	packages, err := dynamicClient.Resource(api.SchemeGroupVersion.WithResource("packages")).Namespace(svc.Namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return fmt.Errorf("list Packages for Service admission: %w", err)
	}
	for i := range packages.Items {
		raw, err := packages.Items[i].MarshalJSON()
		if err != nil {
			return err
		}
		var pkg api.UDSPackage
		if err := json.Unmarshal(raw, &pkg); err != nil {
			return fmt.Errorf("decode Package for Service admission: %w", err)
		}
		if err := checkServiceOwner(ctx, kube, dynamicClient, &pkg, svc, old, deleting); err != nil {
			return err
		}
	}
	return nil
}

func checkServiceOwner(ctx context.Context, kube coreclient.CoreV1Interface, dynamicClient dynamic.Interface, pkg *api.UDSPackage, svc, old *corev1.Service, deleting bool) error {
	protected := map[*api.Expose]*api.Sso{}
	var target *api.Expose
	if pkg.Spec != nil {
		for i := range pkg.Spec.Sso {
			client := &pkg.Spec.Sso[i]
			if expose := GetHostExposure(pkg, client); expose != nil {
				protected[expose] = client
				if value(expose.Service) == svc.Name {
					target = expose
				}
			}
		}
	}
	previous := false
	if target == nil {
		var err error
		previous, err = hasPreviousRoute(ctx, dynamicClient, pkg, svc.Name)
		if err != nil {
			return err
		}
	}
	if deleting {
		if target == nil && !previous {
			return nil
		}
		ns, err := kube.Namespaces().Get(ctx, svc.Namespace, metav1.GetOptions{})
		if err != nil {
			return fmt.Errorf("check namespace termination for Service admission: %w", err)
		}
		if ns.DeletionTimestamp != nil {
			return nil
		}
		return fmt.Errorf("Withdraw the protected Package exposure before deleting Service %s", svc.Name)
	}
	if previous {
		return fmt.Errorf("Wait for the Package to withdraw the protected route to Service %s", svc.Name)
	}
	if len(protected) == 0 {
		return nil
	}
	if target != nil {
		if _, err := ValidateProtectedService(pkg, target, svc, old); err != nil {
			return err
		}
		var prior map[string]string
		if old != nil {
			prior = old.Spec.Selector
		} else if pkg.Status != nil {
			for _, client := range pkg.Status.AuthserviceClients {
				if client.ClientID == protected[target].ClientID {
					prior = client.Selector
					break
				}
			}
		}
		if prior != nil && !maps.Equal(prior, svc.Spec.Selector) {
			return fmt.Errorf("Withdraw the protected Package exposure before changing the selector for Service %s", svc.Name)
		}
	}
	exposed := false
	var peers []*api.Expose
	for i := range pkg.Spec.Network.Expose {
		expose := &pkg.Spec.Network.Expose[i]
		if value(expose.Service) == svc.Name {
			exposed = true
		} else if value(expose.Service) != "" && (target != nil || protected[expose] != nil) {
			peers = append(peers, expose)
		}
	}
	if !exposed || len(peers) == 0 {
		return nil
	}
	services, err := namespaceServices(ctx, kube, svc.Namespace)
	if err != nil {
		return err
	}
	for _, peer := range peers {
		live := services[*peer.Service]
		if live == nil && protected[peer] == nil {
			continue
		}
		// Concurrent Service creates must also respect an admitted host selector.
		selector := peer.Selector
		if live != nil {
			selector = live.Spec.Selector
		}
		if svc.Spec.Type == corev1.ServiceTypeExternalName || (live != nil && live.Spec.Type == corev1.ServiceTypeExternalName) ||
			len(svc.Spec.Selector) == 0 || len(selector) == 0 || SelectorsOverlap(svc.Spec.Selector, selector) {
			return fmt.Errorf("Cannot isolate Service %s from %s", svc.Name, *peer.Service)
		}
	}
	return nil
}

func hasPreviousRoute(ctx context.Context, client dynamic.Interface, pkg *api.UDSPackage, name string) (bool, error) {
	if pkg.UID == "" || pkg.Generation <= 1 || (pkg.Status != nil && value(pkg.Status.ObservedGeneration) == pkg.Generation && value(pkg.Status.Phase) == api.PhaseReady) {
		return false, nil
	}
	gvr := schema.GroupVersionResource{Group: "networking.istio.io", Version: "v1", Resource: "virtualservices"}
	selector := labels.Set{"uds/package": pkg.Name, "uds/for": "host-auth"}.String()
	routes, err := client.Resource(gvr).Namespace(pkg.Namespace).List(ctx, metav1.ListOptions{LabelSelector: selector})
	if err != nil {
		return false, fmt.Errorf("check previous host authentication routes: %w", err)
	}
	expected := name + "." + pkg.Namespace + ".svc.cluster.local"
	for _, route := range routes.Items {
		http, _, err := unstructured.NestedSlice(route.Object, "spec", "http")
		if err != nil {
			return false, err
		}
		for _, rule := range http {
			entry, _ := rule.(map[string]any)
			destinations, _, err := unstructured.NestedSlice(entry, "route")
			if err != nil {
				return false, err
			}
			for _, destination := range destinations {
				item, _ := destination.(map[string]any)
				host, _, err := unstructured.NestedString(item, "destination", "host")
				if err != nil {
					return false, err
				}
				if host == expected {
					return true, nil
				}
			}
		}
	}
	return false, nil
}
