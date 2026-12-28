// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package udspackage

import (
	"context"

	"fmt"

	"sort"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"k8s.io/utils/ptr"

	udsv1alpha1 "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"

	"github.com/defenseunicorns/uds-core/src/go-controller/internal/config"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/authpolicy"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/cabundle"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/envoygateway"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/hostauth"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/istio"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/monitoring"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/network"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/probes"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/sso"
	hostcheck "github.com/defenseunicorns/uds-core/src/go-controller/internal/hostauth"

	"github.com/defenseunicorns/uds-core/src/go-controller/internal/store"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/utils"
)

// PackageController handles reconciliation of UDS Package resources.
func (c *PackageController) reconcilePackageFlow(ctx context.Context, pkg *udsv1alpha1.UDSPackage) error {
	namespace := pkg.Namespace
	istioMode := pkg.Spec.GetServiceMeshMode()

	var netPolCount int
	var authPolCount int
	var endpoints []string
	var ssoClientNames []string
	var authserviceClients []udsv1alpha1.AuthserviceClient
	var monitors []string
	var probeNames []string
	var waypointEntries []store.WaypointEntry

	// Resolve host targets on a working copy. Persist the declared spec and only
	// journal the resolved selectors in status for failover and later cleanup.
	declared := pkg
	if hasHostAuthentication(pkg) {
		cfg := config.Get()
		if err := hostcheck.ValidatePackage(pkg, cfg.Domain, cfg.AdminDomain); err != nil {
			return err
		}
		pkg = pkg.DeepCopy()
		if err := hostcheck.ResolveHostSelectors(ctx, c.kubeClient.CoreV1(), pkg); err != nil {
			return err
		}
	}

	// 1. Network Policies
	if c.flags.NetworkPolicies {
		c.logger.Info("Reconciling network policies", "namespace", namespace, "package", pkg.Name, "istioMode", istioMode)
		count, err := network.Reconcile(ctx, c.kubeClient.NetworkingV1(), pkg, namespace, istioMode)
		if err != nil {
			return fmt.Errorf("network policies: %w", err)
		}
		netPolCount = count
		c.logger.Info("Network policies reconciled", "count", count, "namespace", namespace, "package", pkg.Name)
	} else {
		c.logger.Debug("Skipping network policies (disabled)", "package", pkg.Name)
	}

	// Install host protection before enabling the mesh or publishing routes.
	identity := c.flags.SSO && isIdentityDeployed(ctx, c.udsClient)
	var ssoClients map[string]sso.Client
	if identity {
		if err := sso.EnsureOperatorSecret(ctx, c.kubeClient.CoreV1()); err != nil {
			return err
		}
		var err error
		ssoClients, err = sso.ReconcileKeycloak(ctx, c.kubeClient.CoreV1(), pkg)
		if err != nil {
			return fmt.Errorf("keycloak: %w", err)
		}
		for id := range ssoClients {
			ssoClientNames = append(ssoClientNames, id)
		}
		if err := hostauth.ApplyHostPolicies(ctx, c.dynamicClient, c.kubeClient.CoreV1(), pkg); err != nil {
			return fmt.Errorf("install host authentication: %w", err)
		}
	} else if c.flags.SSO && len(pkg.GetSpec().Sso) > 0 {
		return fmt.Errorf("Identity & Authorization is not deployed, but the package has SSO configuration")
	}

	// 2. Authorization Policies
	if c.flags.AuthorizationPolicies {
		c.logger.Info("Reconciling authorization policies", "namespace", namespace, "package", pkg.Name)
		count, err := authpolicy.Reconcile(ctx, c.dynamicClient, pkg, namespace, istioMode)
		if err != nil {
			return fmt.Errorf("authorization policies: %w", err)
		}
		authPolCount = count
		c.logger.Info("Authorization policies reconciled", "count", count, "namespace", namespace, "package", pkg.Name)
	} else {
		c.logger.Debug("Skipping authorization policies (disabled)", "package", pkg.Name)
	}

	// 3. Istio Injection
	if c.flags.IstioInjection {
		c.logger.Info("Configuring Istio injection", "namespace", namespace, "package", pkg.Name, "mode", istioMode)
		if err := istio.EnableIstio(ctx, c.kubeClient.CoreV1(), pkg); err != nil {
			return fmt.Errorf("istio injection: %w", err)
		}
		c.logger.Info("Istio injection configured", "namespace", namespace, "package", pkg.Name)
	} else {
		c.logger.Debug("Skipping istio injection (disabled)", "package", pkg.Name)
	}

	// Publish waypoint topology to admission only after all side effects and
	// the Ready status commit. Failed attempts retain the prior topology.
	if identity {
		if c.flags.IstioInjection && istioMode == udsv1alpha1.Ambient {
			if err := sso.ReconcileAuthserviceWaypoints(ctx, c.dynamicClient, c.kubeClient, pkg, namespace); err != nil {
				return fmt.Errorf("authservice waypoints: %w", err)
			}
			for _, spec := range pkg.GetSpec().Sso {
				if spec.EnableAuthserviceSelector != nil {
					waypointEntries = append(waypointEntries, store.WaypointEntry{
						Selector:     spec.EnableAuthserviceSelector,
						WaypointName: utils.WaypointName(spec.ClientID),
					})
				}
			}
		}
		var err error
		authserviceClients, err = sso.ReconcileAuthservice(ctx, c.kubeClient, pkg, ssoClients)
		if err != nil {
			return fmt.Errorf("authservice: %w", err)
		}
		if c.flags.AuthorizationPolicies {
			if err := sso.ReconcileAuthservicePolicies(ctx, c.dynamicClient, pkg, namespace, istioMode); err != nil {
				return fmt.Errorf("authservice policies: %w", err)
			}
		}
	}

	// 5. Istio Ingress
	if c.flags.IstioIngress {
		c.logger.Info("Reconciling Istio ingress resources", "namespace", namespace, "package", pkg.Name, "exposeCount", len(pkg.Spec.GetExpose()))
		ep, err := istio.ReconcileIngress(ctx, c.dynamicClient, pkg, namespace)
		if err != nil {
			return fmt.Errorf("istio ingress: %w", err)
		}
		endpoints = ep
		if err := envoygateway.Reconcile(ctx, c.dynamicClient, c.kubeClient, pkg, c.packageLister); err != nil {
			return fmt.Errorf("UDP ingress: %w", err)
		}
		c.logger.Info("Istio ingress resources reconciled", "endpointCount", len(ep), "endpoints", ep, "package", pkg.Name)
	} else {
		c.logger.Debug("Skipping istio ingress (disabled)", "package", pkg.Name)
	}

	// Withdraw old protections and credentials only once the associated
	// routes have switched or disappeared from the API.
	if identity {
		if c.flags.AuthorizationPolicies {
			if err := sso.RetireAuthservicePolicies(ctx, c.dynamicClient, pkg); err != nil {
				return fmt.Errorf("retire selector policies: %w", err)
			}
		}
		if c.flags.IstioInjection {
			if istioMode == udsv1alpha1.Ambient {
				if err := sso.RetireAuthserviceWaypoints(ctx, c.dynamicClient, c.kubeClient, pkg); err != nil {
					return err
				}
			} else if err := sso.PurgeAuthserviceWaypoints(ctx, c.dynamicClient, c.kubeClient, pkg, namespace); err != nil {
				return err
			}
		}
		if err := sso.PurgeSSOSecrets(ctx, c.kubeClient.CoreV1(), pkg); err != nil {
			return fmt.Errorf("purge obsolete credentials: %w", err)
		}
	}
	if c.flags.IstioIngress && pkg.Generation > 1 && pkg.UID != "" {
		if err := hostauth.PurgeHostPolicies(ctx, c.dynamicClient, pkg); err != nil {
			return fmt.Errorf("retire host policies: %w", err)
		}
	}

	// 6. Istio Egress
	if c.flags.IstioEgress {
		c.logger.Info("Reconciling Istio egress resources", "namespace", namespace, "package", pkg.Name)
		if err := istio.ReconcileEgressWithClients(ctx, c.dynamicClient, c.kubeClient, pkg, namespace, c.packageLister); err != nil {
			return fmt.Errorf("istio egress: %w", err)
		}
		c.logger.Info("Istio egress resources reconciled", "namespace", namespace, "package", pkg.Name)
	} else {
		c.logger.Debug("Skipping istio egress (disabled)", "package", pkg.Name)
	}

	// 7. Pod Monitors
	if c.flags.PodMonitors {
		c.logger.Info("Reconciling pod monitors", "namespace", namespace, "package", pkg.Name)
		names, err := monitoring.ReconcilePodMonitors(ctx, c.dynamicClient, pkg, namespace)
		if err != nil {
			return fmt.Errorf("pod monitors: %w", err)
		}
		monitors = append(monitors, names...)
		c.logger.Info("Pod monitors reconciled", "count", len(names), "names", names, "package", pkg.Name)
	} else {
		c.logger.Debug("Skipping pod monitors (disabled)", "package", pkg.Name)
	}

	// 8. Service Monitors
	if c.flags.ServiceMonitors {
		c.logger.Info("Reconciling service monitors", "namespace", namespace, "package", pkg.Name)
		names, err := monitoring.ReconcileServiceMonitors(ctx, c.dynamicClient, pkg, namespace)
		if err != nil {
			return fmt.Errorf("service monitors: %w", err)
		}
		monitors = append(monitors, names...)
		c.logger.Info("Service monitors reconciled", "count", len(names), "names", names, "package", pkg.Name)
	} else {
		c.logger.Debug("Skipping service monitors (disabled)", "package", pkg.Name)
	}

	// 9. Uptime Probes
	if c.flags.UptimeProbes {
		c.logger.Info("Reconciling uptime probes", "namespace", namespace, "package", pkg.Name)
		probeResult, err := probes.ReconcileWithClients(ctx, c.dynamicClient, c.kubeClient, pkg, namespace)
		if err != nil {
			return fmt.Errorf("uptime probes: %w", err)
		}
		probeNames = probeResult.ProbeNames
		ssoClientNames = append(ssoClientNames, probeResult.SSOClients...)
		c.logger.Info("Uptime probes reconciled", "probeCount", len(probeResult.ProbeNames), "probes", probeResult.ProbeNames, "package", pkg.Name)
	} else {
		c.logger.Debug("Skipping uptime probes (disabled)", "package", pkg.Name)
	}

	// 10. SSO Cleanup
	if c.flags.SSO {
		c.logger.Debug("Purging orphaned SSO clients", "package", pkg.Name, "currentClients", ssoClientNames)
		if err := sso.PurgeSSOClients(ctx, pkg, ssoClientNames); err != nil {
			return fmt.Errorf("purge orphaned SSO clients: %w", err)
		}
		if err := sso.PurgeAuthserviceClients(ctx, c.kubeClient, pkg); err != nil {
			return fmt.Errorf("purge authservice clients: %w", err)
		}
	}

	// 11. CA Bundle
	if c.flags.CABundle {
		c.logger.Info("Reconciling CA bundle", "namespace", namespace, "package", pkg.Name)
		if err := cabundle.Reconcile(ctx, c.kubeClient.CoreV1(), pkg, namespace); err != nil {
			return fmt.Errorf("ca bundle: %w", err)
		}
		c.logger.Info("CA bundle reconciled", "namespace", namespace, "package", pkg.Name)
	} else {
		c.logger.Debug("Skipping CA bundle (disabled)", "package", pkg.Name)
	}

	sort.Strings(ssoClientNames)
	// Update status to Ready
	authPolCountWithAuthservice := int64(authPolCount + len(authserviceClients)*2)
	netPolCount64 := int64(netPolCount)

	declared.Status = &udsv1alpha1.PackageStatus{
		Phase:                    ptr.To(udsv1alpha1.PhaseReady),
		Conditions:               readinessConditions(true, pkg.GetStatus().Conditions...),
		ObservedGeneration:       &pkg.Generation,
		MeshMode:                 &istioMode,
		SsoClients:               ssoClientNames,
		AuthserviceClients:       authserviceClients,
		Endpoints:                endpoints,
		Monitors:                 monitors,
		Probes:                   probeNames,
		NetworkPolicyCount:       &netPolCount64,
		AuthorizationPolicyCount: &authPolCountWithAuthservice,
	}
	declared.Status.RetryAttempt.Set(0)
	_, err := c.udsClient.UDSPackages(pkg.Namespace).UpdateStatus(ctx, declared, metav1.UpdateOptions{})
	if err == nil {
		c.waypointStore.SetForPackage(namespace, string(pkg.UID), waypointEntries)
	}
	return err
}
