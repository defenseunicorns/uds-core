// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package hostauth

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	coreclient "k8s.io/client-go/kubernetes/typed/core/v1"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/config"
	hostcheck "github.com/defenseunicorns/uds-core/src/go-controller/internal/hostauth"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/resources"
)

var virtualServices = schema.GroupVersionResource{Group: "networking.istio.io", Version: "v1beta1", Resource: "virtualservices"}

// ApplyHostPolicies must finish before the protected VirtualService is published.
func ApplyHostPolicies(ctx context.Context, dyn dynamic.Interface, kube coreclient.CoreV1Interface, pkg *api.UDSPackage) error {
	var namespaceUID types.UID
	for i := range pkg.GetSpec().Sso {
		browser := &pkg.Spec.Sso[i]
		if browser.Authservice == nil {
			continue
		}
		if namespaceUID == "" {
			ns, err := kube.Namespaces().Get(ctx, pkg.Namespace, metav1.GetOptions{})
			if err != nil {
				return fmt.Errorf("read owner namespace for host policies: %w", err)
			}
			namespaceUID = ns.UID
			if namespaceUID == "" || pkg.UID == "" {
				return fmt.Errorf("host policies require Namespace and Package UIDs")
			}
		}
		manifests, err := hostManifests(pkg, hostcheck.GetHostExposure(pkg, browser), browser, namespaceUID)
		if err != nil {
			return err
		}
		for _, resource := range manifests {
			if err := resources.ServerSideApply(ctx, dyn, resource.gvr, resource.obj); err != nil {
				return fmt.Errorf("apply %s for host client %s: %w", resource.obj.GetKind(), browser.ClientID, err)
			}
		}
	}
	return nil
}

// WaitForHostRouteRetirement checks the API server, including routes that lost
// their discovery labels. The reconcile queue retries until withdrawal completes.
func WaitForHostRouteRetirement(ctx context.Context, dyn dynamic.Interface, namespace string, hosts []string, pkgUID string) error {
	if len(hosts) == 0 {
		return nil
	}
	routes, err := dyn.Resource(virtualServices).Namespace(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return fmt.Errorf("list routes for protected hosts: %w", err)
	}
	for _, route := range routes.Items {
		current, _, err := unstructured.NestedStringSlice(route.Object, "spec", "hosts")
		if err != nil {
			return err
		}
		if !slices.ContainsFunc(current, func(host string) bool { return slices.Contains(hosts, host) }) {
			continue
		}
		http, _, err := unstructured.NestedSlice(route.Object, "spec", "http")
		if err != nil {
			return err
		}
		for _, rule := range http {
			item, _ := rule.(object)
			name, _, err := unstructured.NestedString(item, "name")
			if err != nil {
				return err
			}
			if strings.HasPrefix(name, "uds-host-auth-"+pkgUID+"-") {
				return fmt.Errorf("waiting for protected route %s/%s to be withdrawn from the API", namespace, route.GetName())
			}
		}
	}
	return nil
}

func hostSelector(pkg *api.UDSPackage) metav1.ListOptions {
	return metav1.ListOptions{LabelSelector: "uds/for=host-auth,uds/package=" + pkg.Name}
}

func deleteIfUnchanged(ctx context.Context, client dynamic.ResourceInterface, item *unstructured.Unstructured) error {
	uid, version := item.GetUID(), item.GetResourceVersion()
	if uid == "" || version == "" {
		return fmt.Errorf("cannot safely delete %s/%s without UID and resourceVersion", item.GetNamespace(), item.GetName())
	}
	err := client.Delete(ctx, item.GetName(), metav1.DeleteOptions{
		Preconditions: &metav1.Preconditions{UID: &uid, ResourceVersion: &version},
	})
	if err != nil && !apierrors.IsNotFound(err) {
		return fmt.Errorf("delete host resource %s/%s: %w", item.GetNamespace(), item.GetName(), err)
	}
	return nil
}

// Gateway objects live outside the Package namespace. Their durable owner is
// the Namespace; the immutable Package UID in the name separates its Packages.
func removable(item *unstructured.Unstructured, pkg *api.UDSPackage, deleting bool) bool {
	if pkg.UID == "" || !strings.HasPrefix(item.GetName(), "host-auth-"+string(pkg.UID)+"-") {
		return false
	}
	if item.GetNamespace() == gatewayNamespace {
		if !slices.ContainsFunc(item.GetOwnerReferences(), func(ref metav1.OwnerReference) bool {
			return ref.Kind == "Namespace" && ref.APIVersion == "v1" && ref.Name == pkg.Namespace && ref.UID != ""
		}) {
			return false
		}
	} else if !resources.OwnedByPackage(item, pkg.UID) {
		return false
	}
	generation, err := strconv.ParseInt(item.GetLabels()["uds/generation"], 10, 64)
	return deleting || (err == nil && generation < pkg.Generation)
}

// PurgeHostPolicies removes obsolete generations after ingress reconciliation.
func PurgeHostPolicies(ctx context.Context, dyn dynamic.Interface, pkg *api.UDSPackage) error {
	return purgePolicies(ctx, dyn, pkg, false)
}

func purgePolicies(ctx context.Context, dyn dynamic.Interface, pkg *api.UDSPackage, deleting bool) error {
	protected := map[string]bool{}
	if !deleting {
		cfg := config.Get()
		for i := range pkg.GetSpec().Sso {
			if expose := hostcheck.GetHostExposure(pkg, &pkg.Spec.Sso[i]); expose != nil {
				protected[hostcheck.FQDN(expose, cfg.Domain, cfg.AdminDomain)] = true
			}
		}
	}
	selector := hostSelector(pkg)
	guards, err := dyn.Resource(extension.gvr).Namespace(pkg.Namespace).List(ctx, selector)
	if err != nil {
		return fmt.Errorf("list host TrafficExtensions: %w", err)
	}
	var retiring []string
	for i := range guards.Items {
		guard := &guards.Items[i]
		host := guard.GetAnnotations()["uds/protected-host"]
		if host != "" && !protected[host] && removable(guard, pkg, deleting) {
			retiring = append(retiring, host)
		}
	}
	if err := WaitForHostRouteRetirement(ctx, dyn, pkg.Namespace, retiring, string(pkg.UID)); err != nil {
		return err
	}

	// Keep the channel guard (and its protected-host annotation) until the
	// other resources are gone, including across partially completed retries.
	for _, ns := range []string{gatewayNamespace, pkg.Namespace} {
		for _, kind := range []resourceType{telemetry, authorization, envoyFilter, requestAuth, extension} {
			client := dyn.Resource(kind.gvr).Namespace(ns)
			items, err := client.List(ctx, selector)
			if err != nil {
				return fmt.Errorf("list %s in %s: %w", kind.kind, ns, err)
			}
			removed := false
			for i := range items.Items {
				if removable(&items.Items[i], pkg, deleting) {
					if err := deleteIfUnchanged(ctx, client, &items.Items[i]); err != nil {
						return err
					}
					removed = true
				}
			}
			if !removed {
				continue
			}
			remaining, err := client.List(ctx, selector)
			if err != nil {
				return fmt.Errorf("confirm %s removal in %s: %w", kind.kind, ns, err)
			}
			for i := range remaining.Items {
				if removable(&remaining.Items[i], pkg, deleting) {
					return fmt.Errorf("waiting for obsolete host %s in %s to be removed", kind.kind, ns)
				}
			}
		}
	}
	return nil
}

// CleanupHostAuthentication withdraws routes first so a terminating or
// concurrently modified VirtualService never outlives its protection.
func CleanupHostAuthentication(ctx context.Context, dyn dynamic.Interface, pkg *api.UDSPackage) error {
	client := dyn.Resource(virtualServices).Namespace(pkg.Namespace)
	routes, err := client.List(ctx, hostSelector(pkg))
	if err != nil {
		return fmt.Errorf("list protected VirtualServices: %w", err)
	}
	var hosts []string
	for i := range routes.Items {
		route := &routes.Items[i]
		if !resources.OwnedByPackage(route, pkg.UID) {
			continue
		}
		names, _, err := unstructured.NestedStringSlice(route.Object, "spec", "hosts")
		if err != nil {
			return err
		}
		hosts = append(hosts, names...)
		if err := deleteIfUnchanged(ctx, client, route); err != nil {
			return err
		}
	}
	if len(routes.Items) > 0 {
		remaining, err := client.List(ctx, hostSelector(pkg))
		if err != nil {
			return fmt.Errorf("confirm protected VirtualService removal: %w", err)
		}
		for i := range remaining.Items {
			if resources.OwnedByPackage(&remaining.Items[i], pkg.UID) {
				return fmt.Errorf("waiting for protected VirtualServices to be removed")
			}
		}
	}
	if err := WaitForHostRouteRetirement(ctx, dyn, pkg.Namespace, hosts, string(pkg.UID)); err != nil {
		return err
	}
	return purgePolicies(ctx, dyn, pkg, true)
}
