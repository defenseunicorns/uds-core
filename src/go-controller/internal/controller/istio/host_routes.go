// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package istio

import (
	"context"
	"crypto/sha256"
	"fmt"
	"sort"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/client-go/dynamic"

	uds "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/hostauth"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/resources"
)

// A stable VirtualService name lets an existing exposure opt in or out without
// creating two simultaneous catch-all routes for the same host.
type hostRoutes struct {
	catchalls map[string][]*unstructured.Unstructured
	previous  map[string][]string
}

func listHostRoutes(ctx context.Context, client dynamic.Interface, pkg *uds.UDSPackage) (*hostRoutes, error) {
	list, err := client.Resource(virtualServiceGVR).Namespace(pkg.Namespace).List(ctx, metav1.ListOptions{LabelSelector: "uds/package=" + pkg.Name})
	if err != nil {
		return nil, fmt.Errorf("list existing ingress routes: %w", err)
	}
	routes := &hostRoutes{catchalls: make(map[string][]*unstructured.Unstructured), previous: make(map[string][]string)}
	for i := range list.Items {
		vs := &list.Items[i]
		if !resources.OwnedByPackage(vs, pkg.UID) {
			continue
		}
		hosts, _, err := unstructured.NestedStringSlice(vs.Object, "spec", "hosts")
		if err != nil {
			return nil, err
		}
		if vs.GetLabels()["uds/for"] == "host-auth" {
			routes.previous[vs.GetName()] = hosts
		}
		gateways, _, err := unstructured.NestedStringSlice(vs.Object, "spec", "gateways")
		if err != nil {
			return nil, err
		}
		if len(hosts) != 1 || len(gateways) != 1 || gateways[0] != "istio-tenant-gateway/tenant-gateway" {
			continue
		}
		http, _, err := unstructured.NestedSlice(vs.Object, "spec", "http")
		if err != nil {
			return nil, err
		}
		for _, h := range http {
			route, ok := h.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("malformed HTTP route in %s", vs.GetName())
			}
			match, _, err := unstructured.NestedSlice(route, "match")
			if err != nil {
				return nil, err
			}
			if len(match) == 0 {
				routes.catchalls[hosts[0]] = append(routes.catchalls[hosts[0]], vs)
				break
			}
		}
	}
	return routes, nil
}

func (r *hostRoutes) prepare(ctx context.Context, client dynamic.Interface, pkg *uds.UDSPackage, expose *uds.Expose, index int, vs *unstructured.Unstructured) error {
	host := getFqdn(*expose)
	var browser *uds.Sso
	for i := range pkg.GetSpec().Sso {
		c := &pkg.Spec.Sso[i]
		if c.Authservice != nil && expose.Host != nil && c.Authservice.Host.ExposeHost == *expose.Host {
			browser = c
			break
		}
	}
	previous := r.catchalls[host]
	reuse := browser != nil
	for _, vs := range previous {
		if _, protected := r.previous[vs.GetName()]; protected || vs.GetLabels()["uds/for"] == "ingress" {
			reuse = true
		}
	}
	if !reuse || normalizeGateway(expose.Gateway) != "tenant" {
		return nil
	}
	if len(previous) == 0 {
		id := sha256.Sum256([]byte(host))
		vs.SetName(fmt.Sprintf("host-auth-%s-%x", pkg.UID, id[:6]))
	} else {
		sort.Slice(previous, func(i, j int) bool { return previous[i].GetName() < previous[j].GetName() })
		vs.SetName(previous[0].GetName())
		if len(previous) > 1 {
			if err := r.withdrawDuplicates(ctx, client, pkg, previous, host); err != nil {
				return err
			}
		}
	}
	labels := vs.GetLabels()
	route := fmt.Sprintf("uds-host-retired-%s-%d-%d", pkg.UID, pkg.Generation, index)
	// Explicitly replace the Pepr-owned marker during a manager change.
	labels["uds/for"] = "ingress"
	if browser != nil {
		labels["uds/for"] = "host-auth"
		route = hostauth.HostAuthRouteName(pkg, expose, browser)
	}
	vs.SetLabels(labels)
	http, _, err := unstructured.NestedSlice(vs.Object, "spec", "http")
	if err != nil || len(http) == 0 {
		return fmt.Errorf("missing tenant HTTP route for %s", host)
	}
	http[0].(map[string]any)["name"] = route
	return unstructured.SetNestedSlice(vs.Object, http, "spec", "http")
}

func (r *hostRoutes) withdrawDuplicates(ctx context.Context, client dynamic.Interface, pkg *uds.UDSPackage, duplicates []*unstructured.Unstructured, host string) error {
	rc := client.Resource(virtualServiceGVR).Namespace(pkg.Namespace)
	for _, vs := range duplicates {
		uid, version := vs.GetUID(), vs.GetResourceVersion()
		err := rc.Delete(ctx, vs.GetName(), metav1.DeleteOptions{Preconditions: &metav1.Preconditions{UID: &uid, ResourceVersion: &version}})
		if err != nil && !apierrors.IsNotFound(err) {
			return err
		}
	}
	for _, vs := range duplicates {
		_, err := rc.Get(ctx, vs.GetName(), metav1.GetOptions{})
		if err == nil {
			return fmt.Errorf("waiting for duplicate routes on %s to retire", host)
		}
		if !apierrors.IsNotFound(err) {
			return err
		}
		delete(r.previous, vs.GetName())
	}
	return hostauth.WaitForHostRouteRetirement(ctx, client, pkg.Namespace, []string{host}, string(pkg.UID))
}

func (r *hostRoutes) checkRetirement(ctx context.Context, client dynamic.Interface, pkg *uds.UDSPackage, generation string) error {
	if len(r.previous) == 0 {
		return nil
	}
	current, err := client.Resource(virtualServiceGVR).Namespace(pkg.Namespace).List(ctx, metav1.ListOptions{LabelSelector: "uds/package=" + pkg.Name + ",uds/for=host-auth"})
	if err != nil {
		return err
	}
	for i := range current.Items {
		vs := &current.Items[i]
		if !resources.OwnedByPackage(vs, pkg.UID) {
			continue
		}
		if vs.GetDeletionTimestamp() != nil || vs.GetLabels()["uds/generation"] != generation {
			return fmt.Errorf("waiting for protected route %s to match generation %s", vs.GetName(), generation)
		}
		delete(r.previous, vs.GetName())
	}
	var hosts []string
	for _, names := range r.previous {
		hosts = append(hosts, names...)
	}
	return hostauth.WaitForHostRouteRetirement(ctx, client, pkg.Namespace, hosts, string(pkg.UID))
}
