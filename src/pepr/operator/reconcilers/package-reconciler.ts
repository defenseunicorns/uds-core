/**
 * Copyright 2024-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { getReadinessConditions, handleFailure, shouldSkip, updateStatus, writeEvent } from ".";
import { K8s } from "pepr";
import { WatchPhase } from "kubernetes-fluent-client/dist/fluent/shared-types";
import {
  applyHostPolicies,
  cleanupHostAuthentication,
  purgeHostPolicies,
  resolveHostSelectors,
} from "../controllers/keycloak/authservice/host-resources";
import { resolveNativeInternalSources } from "../controllers/keycloak/authservice/host-internal-sources";
import { Component, setupLogger } from "../../logger";
import { caBundleConfigMap } from "../controllers/ca-bundles/ca-bundle";
import { UDSConfig } from "../controllers/config/config";
import {
  envoyGatewayResources,
  hasDefaultModeUDPExpose,
  reconcileDefaultGatewayListeners,
  removeDefaultListenerMapEntry,
} from "../controllers/envoy-gateway/udp-route-resources";
import { createHostResourceMap, reconcileSharedEgressResources } from "../controllers/istio/egress";
import { istioEgressResources } from "../controllers/istio/egress-orchestrator";
import { istioResources } from "../controllers/istio/istio-resources";
import { cleanupNamespace, enableIstio } from "../controllers/istio/namespace";
import { PackageAction } from "../controllers/istio/types";
import {
  authservice,
  cleanupAuthservice,
  purgeAuthserviceClients,
} from "../controllers/keycloak/authservice/authservice";
import { keycloak, purgeSSOClients, purgeSSOSecrets } from "../controllers/keycloak/client-sync";
import { Client } from "../controllers/keycloak/types";
import { podMonitor } from "../controllers/monitoring/pod-monitor";
import { serviceMonitor } from "../controllers/monitoring/service-monitor";
import { generateAuthorizationPolicies } from "../controllers/network/authorizationPolicies";
import { probe } from "../controllers/uptime/probe";
import { updateBlackboxConfig } from "../controllers/uptime/config";
import { networkPolicies } from "../controllers/network/policies";
import { retryWithDelay } from "../controllers/utils";
import { Phase, UDSPackage } from "../crd";
import { AuthserviceClient, Mode, StatusObject } from "../crd/generated/package-v1alpha1";
import { migrate } from "../crd/migrate";

// @lulaStart 5c6d86fa-5206-4bb5-a685-62ec52ff5694
// configure subproject logger
const log = setupLogger(Component.OPERATOR_RECONCILERS);
const reconciling = new Map<string, Promise<void>>();
const finalizing = new Set<string>();

/**
 * The reconciler is called from the queue and is responsible for reconciling the state of the package
 * with the cluster. This includes creating the network policies, virtual services, sso, and monitoring config.
 *
 * @param pkg the package to reconcile
 */
export async function packageReconciler(pkg: UDSPackage, phase?: WatchPhase) {
  const metadata = pkg.metadata!;
  const { namespace, name } = metadata;
  if (metadata.deletionTimestamp) {
    // Pepr's finalizer handles updates. A terminating Package is replayed as Added after a restart.
    if (phase !== WatchPhase.Added || !metadata.finalizers?.includes("pepr.dev/finalizer")) return;
    if (!(await packageFinalizer(pkg))) return;
    const resource = K8s(UDSPackage, { name, namespace });
    await retryWithDelay(async () => {
      try {
        const current = await K8s(UDSPackage).InNamespace(namespace!).Get(name!);
        const index = current.metadata?.finalizers?.indexOf("pepr.dev/finalizer") ?? -1;
        if (current.metadata?.uid !== metadata.uid || index < 0) return;
        const path = `/metadata/finalizers/${index}`;
        await resource.Patch([
          { op: "test", path: "/metadata/uid", value: metadata.uid },
          { op: "test", path, value: "pepr.dev/finalizer" },
          { op: "remove", path },
        ]);
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }, log);
    return;
  }

  if (finalizing.has(metadata.uid!)) return;
  log.info(
    `Processing Package ${namespace}/${name}, status.phase: ${pkg.status?.phase}, observedGeneration: ${pkg.status?.observedGeneration}, retryAttempt: ${pkg.status?.retryAttempt}`,
  );

  if (shouldSkip(pkg)) {
    log.info(
      `Skipping Package ${namespace}/${name}, status.phase: ${pkg.status?.phase}, observedGeneration: ${pkg.status?.observedGeneration}, retryAttempt: ${pkg.status?.retryAttempt}`,
    );
    return;
  }

  // Migrate the package to the latest version
  migrate(pkg);

  const reconciliation = reconcileWithRetry(pkg);
  reconciling.set(metadata.uid!, reconciliation);
  try {
    await reconciliation;
  } finally {
    reconciling.delete(metadata.uid!);
  }
}

async function reconcileWithRetry(pkg: UDSPackage) {
  const metadata = pkg.metadata!;
  const { namespace, name } = metadata;
  if (pkg.status?.retryAttempt && pkg.status?.retryAttempt > 0) {
    // calculate exponential backoff where backoffSeconds = 3^retryAttempt
    const backOffSeconds = 3 ** pkg.status.retryAttempt;

    log.info(
      { namespace, name, generation: metadata.generation, retryAttempt: pkg.status.retryAttempt },
      `Waiting ${backOffSeconds} seconds before processing package ${namespace}/${name}, status.phase: ${pkg.status?.phase}, observedGeneration: ${pkg.status?.observedGeneration}, retryAttempt: ${pkg.status?.retryAttempt}`,
    );

    try {
      await writeEvent(pkg, {
        message: `Waiting ${backOffSeconds} seconds before retrying package`,
      });
    } catch (eventErr) {
      log.warn(
        { err: eventErr },
        `Error writing retry event for ${namespace}/${name}; continuing with retry`,
      );
    }

    // wait for backOff seconds before retrying
    await new Promise(resolve => setTimeout(resolve, backOffSeconds * 1000));
  }

  try {
    await updateStatus(pkg, { phase: Phase.Pending, conditions: getReadinessConditions(false) });
    await reconcilePackageFlow(pkg);
  } catch (err) {
    await handleFailure(err, pkg);
  }
}

/**
 * Orchestrates the main reconciliation flow for a package.
 * Handles status updates, resource creation, and sequencing.
 */
async function reconcilePackageFlow(pkg: UDSPackage): Promise<void> {
  const metadata = pkg.metadata!;
  const { namespace } = metadata;

  // Get the requested service mesh mode, default to ambient if not specified
  const istioMode = pkg.spec?.network?.serviceMesh?.mode || Mode.Ambient;

  // Host authentication reconciliation order:
  // resolve selectors -> configure Keycloak clients -> apply host policies and filters
  // -> mesh authorization/injection -> Authservice chains -> ingress routes -> retire old resources.
  await resolveHostSelectors(pkg);
  const nativeSources = resolveNativeInternalSources(pkg);
  const netPol = await networkPolicies(pkg, namespace!, istioMode);
  let ssoClients = new Map<string, Client>();
  let authserviceClients: AuthserviceClient[] = [];

  if (UDSConfig.isIdentityDeployed) {
    // Configure Keycloak clients before generating host policy subjects.
    ssoClients = await keycloak(pkg);
    await applyHostPolicies(pkg, nativeSources);
  } else if (pkg.spec?.sso) {
    log.error("Identity & Authorization is not deployed, but the package has SSO configuration");
    throw new Error(
      "Identity & Authorization is not deployed, but the package has SSO configuration",
    );
  }

  // Mesh authorization follows installed host protection; injection can restart Sidecar workloads.
  const authPol = await generateAuthorizationPolicies(pkg, namespace!, istioMode);

  // Enable Istio injection (this may restart pods in sidecar mode)
  await enableIstio(pkg);

  if (UDSConfig.isIdentityDeployed) {
    // Configure Authservice chains only after mesh protection and injection are ready.
    authserviceClients = await authservice(pkg, ssoClients);
  }

  // Publish ingress routes after host policies, mesh authorization, and Authservice chains.
  const endpoints = await istioResources(pkg, namespace!);

  // Retire obsolete chains and host policies only after replacement routes are active.
  if (UDSConfig.isIdentityDeployed) {
    await cleanupAuthservice(pkg, authserviceClients);
    await purgeSSOSecrets(pkg);
  }
  // Generation 1 has no older policy generations for this UID.
  if (metadata.uid && metadata.generation !== 1) {
    await purgeHostPolicies(pkg);
  }

  // Create the Envoy Gateway ingress resources for UDP expose entries.
  await envoyGatewayResources(pkg, namespace!);

  // Reconcile egress resources separately to avoid cycles
  await istioEgressResources(pkg, namespace!);

  // Configure the ServiceMonitors
  const monitors: string[] = [];
  monitors.push(...(await podMonitor(pkg, namespace!)));
  monitors.push(...(await serviceMonitor(pkg, namespace!)));

  // Configure the Uptime Probes
  const { probeNames: probes, ssoClients: probeSsoClients } = await probe(pkg, namespace!);

  // Purge orphaned SSO clients now that both keycloak and probe clients are known
  const allSsoClients = [...ssoClients.keys(), ...probeSsoClients];
  await purgeSSOClients(pkg, allSsoClients);

  // Create the CA Bundle Config Map if needed
  await caBundleConfigMap(pkg, namespace!);

  const readyStatus: StatusObject = {
    phase: Phase.Ready,
    conditions: getReadinessConditions(true),
    ssoClients: allSsoClients,
    authserviceClients,
    endpoints,
    monitors,
    probes,
    networkPolicyCount: netPol.length,
    authorizationPolicyCount:
      authPol.length +
      authserviceClients.length * 2 +
      (pkg.spec?.sso?.filter(s => s.authservice).length ?? 0),
    meshMode: istioMode,
    observedGeneration: metadata.generation,
    retryAttempt: 0, // todo: make this nullable when kfc generates the type
  };

  await updateStatus(pkg, readyStatus);
}

/**
 * The finalizer is called when an update with a deletion timestamp happens.
 * This function removes any SSO/Authservice clients and ensures that Istio Injection is restored to the original state.
 * Return values indicate whether the finalizer should be removed from the CR based on failure or success of cleanup.
 *
 * @param pkg the package to finalize
 */
export async function packageFinalizer(pkg: UDSPackage) {
  const uid = pkg.metadata!.uid!;
  if (finalizing.has(uid)) return false;
  finalizing.add(uid);
  try {
    const reconciliation = reconciling.get(uid);
    if (reconciliation) {
      await reconciliation;
      pkg = await K8s(UDSPackage).InNamespace(pkg.metadata!.namespace!).Get(pkg.metadata!.name!);
      if (pkg.metadata?.uid !== uid) return false;
    }
    migrate(pkg);
    return await finalizePackage(pkg);
  } catch (error) {
    // Pepr removes the finalizer when the callback throws. Retain it for the next attempt.
    log.error(
      { error },
      `Finalization failed for ${pkg.metadata?.namespace}/${pkg.metadata?.name}`,
    );
    return false;
  } finally {
    finalizing.delete(uid);
  }
}

async function finalizePackage(pkg: UDSPackage) {
  log.debug(`Processing removal of package ${pkg.metadata?.namespace}/${pkg.metadata?.name}`);

  // Update Package to indicate removal in progress
  await updateStatus(pkg, { phase: Phase.Removing });

  // Cleanup Istio status on namespace
  try {
    if (pkg.metadata?.uid) {
      await cleanupHostAuthentication(pkg);
    }
    await writeEvent(pkg, {
      message: `Restoring original Istio injection status on namespace`,
      reason: "RemovalInProgress",
      type: "Normal",
    });
    // Cleanup the namespace - retry on failure
    await retryWithDelay(async function cleanupIstioConfig() {
      return cleanupNamespace(pkg);
    }, log);
  } catch (e) {
    log.debug(
      `Restoration of Istio injection status during finalizer failed for ${pkg.metadata?.namespace}/${pkg.metadata?.name}: ${e.message}`,
    );
    await writeEvent(pkg, {
      message: `Restoration of Istio injection status failed: ${e.message}. Istio status must be manually restored, by updating or deleting the istio-injection label and cycling pods.`,
      reason: "RemovalFailed",
      type: "Warning",
    });
    await updateStatus(pkg, { phase: Phase.RemovalFailed });
    return false;
  }

  // Cleanup AuthService Clients
  try {
    await writeEvent(pkg, {
      message: `Removing AuthService configuration for package`,
      reason: "RemovalInProgress",
      type: "Normal",
    });
    // Remove any Authservice configuration - retry on failure
    await retryWithDelay(async function cleanupAuthserviceConfig() {
      const currentMeshMode = pkg.spec?.network?.serviceMesh?.mode || Mode.Ambient;
      return purgeAuthserviceClients(pkg, [], currentMeshMode, currentMeshMode);
    }, log);
  } catch (e) {
    log.debug(
      `Removal of AuthService configuration during finalizer failed for ${pkg.metadata?.namespace}/${pkg.metadata?.name}: ${e.message}`,
    );
    await writeEvent(pkg, {
      message: `Removal of AuthService configuration failed: ${e.message}. AuthService configuration secret should be reviewed and cleaned up as needed.`,
      reason: "RemovalFailed",
      type: "Warning",
    });
    await updateStatus(pkg, { phase: Phase.RemovalFailed });
    return false;
  }

  // Cleanup SSO Clients
  try {
    await writeEvent(pkg, {
      message: `Removing SSO clients for package`,
      reason: "RemovalInProgress",
      type: "Normal",
    });
    // Remove any SSO clients - retry on failure
    await retryWithDelay(async function cleanupSSOClients() {
      return purgeSSOClients(pkg, []);
    }, log);
  } catch (e) {
    log.debug(
      `Removal of SSO clients during finalizer failed for ${pkg.metadata?.namespace}/${pkg.metadata?.name}: ${e.message}`,
    );
    await writeEvent(pkg, {
      message: `Removal of SSO clients failed: ${e.message}. Clients must be manually removed from Keycloak.`,
      reason: "RemovalFailed",
      type: "Warning",
    });
    await updateStatus(pkg, { phase: Phase.RemovalFailed });
    return false;
  }

  // Remove SSO modules for this namespace from the shared blackbox exporter config
  try {
    await retryWithDelay(async function cleanupBlackboxConfig() {
      await updateBlackboxConfig(pkg.metadata!.namespace!, []);
    }, log);
  } catch (e) {
    log.debug(
      `Removal of blackbox SSO modules during finalizer failed for ${pkg.metadata?.namespace}/${pkg.metadata?.name}: ${e.message}`,
    );
    await writeEvent(pkg, {
      message: `Removal of blackbox SSO modules failed: ${e.message}. Blackbox config secret should be reviewed and cleaned up as needed.`,
      reason: "RemovalFailed",
      type: "Warning",
    });
    await updateStatus(pkg, { phase: Phase.RemovalFailed });
    return false;
  }

  // Clean up any shared egress resources
  try {
    await writeEvent(pkg, {
      message: `Reconciling any shared egress resources`,
      reason: "RemovalInProgress",
      type: "Normal",
    });
    // Clean annotations and/or remove any shared egress resources
    await retryWithDelay(async function cleanupSharedEgressResources() {
      await reconcileSharedEgressResources(
        pkg,
        createHostResourceMap(pkg),
        PackageAction.Remove,
        pkg.spec?.network?.serviceMesh?.mode || Mode.Ambient,
      );
    }, log);
  } catch (e) {
    log.debug(
      `Removal of shared egress resources during finalizer failed for ${pkg.metadata?.namespace}/${pkg.metadata?.name}: ${e.message}`,
    );
    await writeEvent(pkg, {
      message: `Removal of shared egress resources failed: ${e.message}`,
      reason: "RemovalFailed",
      type: "Warning",
    });
    await updateStatus(pkg, { phase: Phase.RemovalFailed });
    return false;
  }

  // Recompute the shared default UDP Gateway after package removal. Owner references clean up
  // generated UDPRoutes and NetworkPolicies, but the shared Gateway has no package owner.
  try {
    if (hasDefaultModeUDPExpose(pkg)) {
      removeDefaultListenerMapEntry(pkg);
      await retryWithDelay(async function recomputeDefaultGateway() {
        await reconcileDefaultGatewayListeners();
      }, log);
    }
  } catch (e) {
    log.debug(
      `Removal of Envoy Gateway UDP resources during finalizer failed for ${pkg.metadata?.namespace}/${pkg.metadata?.name}: ${e.message}`,
    );
    await writeEvent(pkg, {
      message: `Removal of Envoy Gateway UDP resources failed: ${e.message}`,
      reason: "RemovalFailed",
      type: "Warning",
    });
    await updateStatus(pkg, { phase: Phase.RemovalFailed });
    return false;
  }

  // Indicate success - all other resources (network policies, virtual services, etc) are cleaned up through owner references
  // See https://kubernetes.io/docs/concepts/overview/working-with-objects/owners-dependents/#ownership-and-finalizers
  log.debug(`Package ${pkg.metadata?.namespace}/${pkg.metadata?.name} removed successfully`);
  return true;
}
// @lulaEnd 5c6d86fa-5206-4bb5-a685-62ec52ff5694
