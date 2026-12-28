// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package hostauth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	coreclient "k8s.io/client-go/kubernetes/typed/core/v1"
)

func tcpPort(service *corev1.Service, number float64) *corev1.ServicePort {
	if service == nil {
		return nil
	}
	for i := range service.Spec.Ports {
		p := &service.Spec.Ports[i]
		if float64(p.Port) == number && (p.Protocol == "" || p.Protocol == corev1.ProtocolTCP) {
			return p
		}
	}
	return nil
}

func ValidateProtectedService(pkg *api.UDSPackage, expose *api.Expose, service, previous *corev1.Service) (map[string]string, error) {
	name := value(expose.Service)
	if service == nil {
		return nil, fmt.Errorf("Host authentication requires Service %s to exist", name)
	}
	if service.Spec.Type == corev1.ServiceTypeExternalName {
		return nil, fmt.Errorf("Host authentication cannot protect ExternalName Service %s; use a selector-backed Service", name)
	}
	selector := service.Spec.Selector
	if len(selector) == 0 {
		return nil, fmt.Errorf("Host authentication requires Service %s to have a non-empty pod selector", name)
	}
	if !MatchesLabels(selector, expose.Selector) {
		actual, _ := json.Marshal(selector)
		expected, _ := json.Marshal(expose.Selector)
		return nil, fmt.Errorf("Service %s selector %s must include Package exposure selector %s", name, actual, expected)
	}
	number := value(expose.Port)
	port := tcpPort(service, number)
	if port == nil {
		return nil, fmt.Errorf("Service %s must expose TCP port %g", name, number)
	}
	expected := number
	if expose.TargetPort != nil {
		expected = *expose.TargetPort
	}
	if port.TargetPort.Type == intstr.Int {
		target := port.TargetPort.IntVal
		if target == 0 {
			target = port.Port
		}
		if float64(target) != expected {
			return nil, fmt.Errorf("Service %s port %g has targetPort %d, but the Package exposure expects targetPort %g", name, number, target, expected)
		}
	} else if prior := tcpPort(previous, number); prior != nil && prior.TargetPort != port.TargetPort {
		target := prior.TargetPort
		if target == (intstr.IntOrString{}) {
			target = intstr.FromInt32(prior.Port)
		}
		return nil, fmt.Errorf("Withdraw the protected Package exposure before changing Service %s targetPort from %s to %s", name, target.String(), port.TargetPort.String())
	}
	if ambient(pkg) && pkg.Spec != nil && pkg.Spec.Network != nil {
		for i, rule := range pkg.Spec.Network.Allow {
			// Older Packages set podLabels. Pepr migrated this field before
			// validating the resolved Service selector.
			allowed := rule.Selector
			if rule.PodLabels != nil {
				allowed = rule.PodLabels
			}
			if rule.Direction == api.Ingress && value(rule.RemoteProtocol) != api.RemoteProtocolUDP && SelectorsOverlap(selector, allowed) && !MatchesLabels(selector, allowed) {
				return nil, fmt.Errorf("Ambient host authentication requires network.allow[%d].selector to cover the full selector of Service %s", i, name)
			}
		}
	}
	return selector, nil
}

func namespaceServices(ctx context.Context, kube coreclient.CoreV1Interface, namespace string) (map[string]*corev1.Service, error) {
	if kube == nil {
		return nil, errors.New("Service admission client is unavailable")
	}
	list, err := kube.Services(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list Services for host authentication: %w", err)
	}
	byName := make(map[string]*corev1.Service, len(list.Items))
	for i := range list.Items {
		svc := &list.Items[i]
		byName[svc.Name] = svc
	}
	return byName, nil
}

// CheckHostServices permits creating a Package before its Services. Reconciliation
// waits for all referenced Services before it publishes any protected route.
func CheckHostServices(ctx context.Context, kube coreclient.CoreV1Interface, pkg *api.UDSPackage) error {
	return validateServices(ctx, kube, pkg, false)
}

// ResolveHostSelectors expands a private working copy only after every target
// has passed isolation checks. Never persist these derived selectors as spec.
func ResolveHostSelectors(ctx context.Context, kube coreclient.CoreV1Interface, pkg *api.UDSPackage) error {
	return validateServices(ctx, kube, pkg, true)
}

func validateServices(ctx context.Context, kube coreclient.CoreV1Interface, pkg *api.UDSPackage, resolve bool) error {
	if pkg.Spec == nil {
		return nil
	}
	var services map[string]*corev1.Service
	for i := range pkg.Spec.Sso {
		client := &pkg.Spec.Sso[i]
		if client.Authservice == nil {
			continue
		}
		expose := GetHostExposure(pkg, client)
		if expose == nil {
			return errors.New("Each authservice.host.exposeHost must identify exactly one exposure and one protecting client in this Package")
		}
		name := value(expose.Service)
		if pkg.Namespace == "istio-system" && name == "istiod" {
			return errors.New("Host authentication cannot protect the Istio control-plane Service istio-system/istiod")
		}
		if services == nil {
			var err error
			services, err = namespaceServices(ctx, kube, pkg.Namespace)
			if err != nil {
				return err
			}
		}
		svc := services[name]
		if svc == nil && !resolve {
			continue
		}
		selector, err := ValidateProtectedService(pkg, expose, svc, nil)
		if err != nil {
			return err
		}
		for index := range pkg.Spec.Network.Expose {
			other := &pkg.Spec.Network.Expose[index]
			if other == expose || value(other.Service) == "" {
				continue
			}
			peer := services[*other.Service]
			if peer == nil && !resolve {
				continue
			}
			if peer == nil || peer.Spec.Type == corev1.ServiceTypeExternalName || len(peer.Spec.Selector) == 0 || SelectorsOverlap(selector, peer.Spec.Selector) {
				return fmt.Errorf("Cannot isolate %s from %s", name, *other.Service)
			}
		}
		for _, other := range pkg.Spec.Sso {
			if other.EnableAuthserviceSelector != nil && SelectorsOverlap(other.EnableAuthserviceSelector, selector) {
				return fmt.Errorf("Legacy Authservice selector overlaps %s", name)
			}
		}
	}
	if resolve && services != nil {
		for i := range pkg.Spec.Sso {
			client := &pkg.Spec.Sso[i]
			if expose := GetHostExposure(pkg, client); expose != nil {
				expose.Selector = maps.Clone(services[*expose.Service].Spec.Selector)
				client.EnableAuthserviceSelector = maps.Clone(expose.Selector)
			}
		}
	}
	return nil
}
