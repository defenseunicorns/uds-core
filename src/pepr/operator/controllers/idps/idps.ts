/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { K8s, kind, type PeprValidateRequest } from "pepr";

import { Component, setupLogger } from "../../../logger";
import { IdpsQuarantine, IdpsRecovery, IdpsState, IdpsStatus, UDSPackage } from "../../crd";
import { Mode } from "../../crd/generated/package-v1alpha1";
import { PolicyReport, PolicyReportResult } from "../../crd/policy-report-v1alpha2";
import { writeEvent } from "../../reconcilers";
import { istioResources } from "../istio/istio-resources";
import { matchesLabels } from "../istio/waypoint-utils";
import { networkPolicies } from "../network/policies";
import {
  exposeSelector,
  IDPS_RECOVER_ANNOTATION,
  IDPS_RECOVER_REQUESTED,
  isActiveIdpsState,
  isFalcoPolicyReport,
  isPackageQuarantined,
  PACKAGE_WIDE_KEY,
  policyReportEventId,
  selectorKey,
} from "./state";

const log = setupLogger(Component.OPERATOR_ISTIO);
// Falcosidekick maps Falco Alert to PolicyReport severity "high" and
// Falco Critical/Emergency to "critical". The output-side minimum priority
// prevents lower Falco priorities from reaching this report.
const BLOCKING_PRIORITIES = new Set(["critical", "high"]);
const IDPS_RETRY_DELAY_MS = 5_000;
const VOLATILE_POD_LABELS = new Set([
  "batch.kubernetes.io/controller-uid",
  "batch.kubernetes.io/job-name",
  "controller-revision-hash",
  "controller-uid",
  "job-name",
  "pod-template-hash",
  "statefulset.kubernetes.io/pod-name",
]);
const WORKLOAD_IDENTITY_LABELS = [
  "app.kubernetes.io/instance",
  "app.kubernetes.io/name",
  "app.kubernetes.io/component",
  "app",
  "k8s-app",
  "name",
  "component",
  "role",
];
const activeIdpsRecoveryPackages = new Map<string, string>();

export async function validateIdpsNetworkPolicy(request: PeprValidateRequest<kind.NetworkPolicy>) {
  const policy = request.Raw;
  const addsAccess =
    (policy.spec?.ingress?.length ?? 0) > 0 || (policy.spec?.egress?.length ?? 0) > 0;
  const namespace = request.Request.namespace ?? policy.metadata?.namespace;
  if (!addsAccess || !namespace) {
    return request.Approve();
  }

  const pkg = await packageInNamespace(namespace);
  const quarantined = pkg?.status?.idps?.quarantines?.some(
    item => item.state === IdpsState.Quarantined,
  );
  if (!pkg || !quarantined) {
    return request.Approve();
  }

  return request.Deny(
    `NetworkPolicy ${namespace}/${policy.metadata?.name} cannot add access while Package ${pkg.metadata?.name} is quarantined`,
  );
}

function isReady(pod: kind.Pod): boolean {
  return Boolean(
    !pod.metadata?.deletionTimestamp &&
    pod.status?.conditions?.some(
      condition => condition.type === "Ready" && condition.status === "True",
    ),
  );
}

function eventTimestamp(result: PolicyReportResult): Date {
  const seconds = result.timestamp?.seconds;
  if (typeof seconds === "number") {
    return new Date(seconds * 1_000 + Math.floor((result.timestamp?.nanos ?? 0) / 1_000_000));
  }
  return new Date();
}

function podReference(report: PolicyReport, result: PolicyReportResult) {
  const resource = result.resources?.find(item => item.kind?.toLowerCase() === "pod");
  const properties = result.properties ?? {};
  const name =
    resource?.name ?? properties["k8s.pod.name"] ?? properties["pod.name"] ?? properties.pod;
  const namespace = resource?.namespace ?? report.metadata?.namespace;
  return { name, namespace };
}

function isBlockingResult(result: PolicyReportResult): boolean {
  const source = result.source?.toLowerCase();
  const outcome = result.result?.toLowerCase();
  return (
    (!source || source === "falco") &&
    (!outcome || outcome === "fail") &&
    BLOCKING_PRIORITIES.has(result.severity?.toLowerCase() ?? "")
  );
}

function shouldReplace(
  current: IdpsQuarantine | undefined,
  event: IdpsQuarantine["event"],
): boolean {
  if (!current) {
    return true;
  }
  if (current.event.id === event.id) {
    return false;
  }

  const eventTime = new Date(event.timestamp).getTime();
  const currentTime = new Date(current.event.timestamp).getTime();
  if (eventTime <= currentTime) {
    return false;
  }
  if (current.state === IdpsState.Acknowledged && current.acknowledgedAt) {
    return eventTime > new Date(current.acknowledgedAt).getTime();
  }
  return true;
}

async function patchIdpsStatus(pkg: UDSPackage, idps: IdpsStatus): Promise<void> {
  await K8s(UDSPackage).PatchStatus({
    metadata: {
      name: pkg.metadata!.name,
      namespace: pkg.metadata!.namespace,
    },
    status: {
      ...pkg.status,
      idps,
    },
  });
  pkg.status = { ...pkg.status, idps };
}

function replacementLabels(labels: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries(labels).filter(([key]) => !VOLATILE_POD_LABELS.has(key)),
  );
}

function packageWorkloadSelectors(pkg: UDSPackage): Record<string, string>[] {
  const selectors = [
    ...(pkg.spec?.network?.expose ?? []).map(exposeSelector),
    ...(pkg.spec?.network?.allow ?? []).map(allow => allow.selector ?? allow.podLabels ?? {}),
    ...(pkg.spec?.monitor ?? []).map(monitor => monitor.podSelector ?? monitor.selector),
    ...(pkg.spec?.sso ?? []).map(client => client.enableAuthserviceSelector ?? {}),
  ].filter(selector => Object.keys(selector).length > 0);
  return [...new Map(selectors.map(selector => [selectorKey(selector), selector])).values()];
}

function stableWorkloadSelector(
  pkg: UDSPackage,
  labels: Record<string, string>,
): Record<string, string> {
  const packageSelectors = packageWorkloadSelectors(pkg)
    .filter(selector => matchesLabels(labels, selector))
    .sort((left, right) => Object.keys(right).length - Object.keys(left).length);
  if (packageSelectors.length > 0) {
    return packageSelectors[0];
  }

  const identityLabels = Object.fromEntries(
    WORKLOAD_IDENTITY_LABELS.filter(key => labels[key] !== undefined).map(key => [
      key,
      labels[key],
    ]),
  );
  return Object.keys(identityLabels).length > 0 ? identityLabels : replacementLabels(labels);
}

function replacementSelector(
  pod: kind.Pod,
  selectors: Record<string, string>[],
): Record<string, string> {
  const labels = pod.metadata?.labels ?? {};
  const matchingSelectors = selectors
    .filter(selector => matchesLabels(labels, selector))
    .sort((left, right) => Object.keys(right).length - Object.keys(left).length);
  return matchingSelectors[0] ?? replacementLabels(labels);
}

function controllerUid(pod: kind.Pod): string | undefined {
  return pod.metadata?.ownerReferences?.find(reference => reference.controller)?.uid;
}

function requiresReplacement(pod: kind.Pod): boolean {
  const terminal = pod.status?.phase === "Succeeded" || pod.status?.phase === "Failed";
  return !terminal && Boolean(controllerUid(pod));
}

export function indexIdpsRecovery(pkg: UDSPackage): void {
  const namespace = pkg.metadata?.namespace;
  const name = pkg.metadata?.name;
  if (!namespace || !name) {
    return;
  }

  const active =
    !pkg.metadata?.deletionTimestamp &&
    (Boolean(pkg.status?.idps?.recovery) ||
      pkg.metadata?.annotations?.[IDPS_RECOVER_ANNOTATION]?.toLowerCase() ===
        IDPS_RECOVER_REQUESTED);
  if (active) {
    activeIdpsRecoveryPackages.set(namespace, name);
  } else if (activeIdpsRecoveryPackages.get(namespace) === name) {
    activeIdpsRecoveryPackages.delete(namespace);
  }
}

function packageWithAcknowledgedQuarantines(pkg: UDSPackage): UDSPackage {
  return {
    ...pkg,
    status: {
      ...pkg.status,
      idps: {
        ...pkg.status?.idps,
        quarantines: (pkg.status?.idps?.quarantines ?? []).map(item =>
          isActiveIdpsState(item.state) ? { ...item, state: IdpsState.Acknowledged } : item,
        ),
      },
    },
  };
}

async function enforceIdpsQuarantine(pkg: UDSPackage, namespace: string): Promise<void> {
  await networkPolicies(pkg, namespace, pkg.spec?.network?.serviceMesh?.mode ?? Mode.Ambient);
  await istioResources(pkg, namespace);
}

export async function scheduleIdpsRetry(pkg: UDSPackage, err: unknown): Promise<void> {
  log.error({ err, package: pkg.metadata }, "IDPS reconciliation failed; scheduling a retry");
  await scheduleIdpsContinuation(pkg, IDPS_RETRY_DELAY_MS);
}

async function scheduleIdpsContinuation(pkg: UDSPackage, delayMs = 1_000): Promise<void> {
  await patchIdpsStatus(pkg, {
    ...pkg.status?.idps,
    retryAt: new Date(Date.now() + delayMs),
  });
}

async function waitForIdpsRetry(pkg: UDSPackage): Promise<void> {
  const retryAt = pkg.status?.idps?.retryAt;
  if (!retryAt) {
    return;
  }
  const delay = new Date(retryAt).getTime() - Date.now();
  if (delay > 0) {
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

async function packageInNamespace(namespace: string): Promise<UDSPackage | undefined> {
  const packages = await K8s(UDSPackage).InNamespace(namespace).Get();
  return packages.items.find(pkg => pkg.spec?.idps?.enabled) ?? packages.items[0];
}

async function quarantineResult(
  pkg: UDSPackage,
  report: PolicyReport,
  result: PolicyReportResult,
  quarantines: IdpsQuarantine[],
): Promise<IdpsQuarantine["event"] | undefined> {
  const pod = podReference(report, result);
  if (!pod.name || !pod.namespace) {
    log.warn({ result }, "Ignoring Falco PolicyReport result without a Pod reference");
    return undefined;
  }

  let targets: { key: string; selector?: Record<string, string> }[] = [];
  let affectedLabels: Record<string, string> = {};
  try {
    const affectedPod = await K8s(kind.Pod).InNamespace(pod.namespace).Get(pod.name);
    const labels = affectedPod.metadata?.labels ?? {};
    affectedLabels = stableWorkloadSelector(pkg, labels);
    targets = (pkg.spec?.network?.expose ?? [])
      .map(expose => exposeSelector(expose))
      .filter(selector => Object.keys(selector).length > 0 && matchesLabels(labels, selector))
      .map(selector => ({ key: selectorKey(selector), selector }));
    targets = [...new Map(targets.map(target => [target.key, target])).values()];
  } catch (err) {
    log.warn(
      { err, namespace: pod.namespace, pod: pod.name },
      "Affected Pod could not be read; quarantining all package ingress",
    );
    targets = [{ key: PACKAGE_WIDE_KEY }];
  }

  if (targets.length === 0) {
    log.warn(
      { namespace: pod.namespace, pod: pod.name },
      "Affected Pod does not match an expose selector; quarantining the package",
    );
    targets = [
      {
        key: PACKAGE_WIDE_KEY,
        selector: Object.keys(affectedLabels).length > 0 ? affectedLabels : undefined,
      },
    ];
  }

  const timestamp = eventTimestamp(result);
  const event = {
    id: policyReportEventId(pod.namespace, result),
    pod: pod.name,
    policy: result.policy ?? result.rule ?? "unknown",
    priority: result.severity!.toLowerCase(),
    timestamp,
  };
  let changed = false;
  let requiresEnforcement = false;

  for (const target of targets) {
    const index = quarantines.findIndex(item => item.key === target.key);
    const current = quarantines[index];
    if (current?.event.id === event.id && current.state !== IdpsState.Acknowledged) {
      requiresEnforcement = true;
    }
    if (!shouldReplace(current, event)) {
      continue;
    }
    const next: IdpsQuarantine = {
      ...target,
      event,
      state: IdpsState.Quarantined,
    };
    if (index === -1) {
      quarantines.push(next);
    } else {
      quarantines[index] = next;
    }
    changed = true;
  }

  if (!changed && !requiresEnforcement) {
    return undefined;
  }
  return event;
}

export async function reconcilePolicyReport(report: PolicyReport): Promise<void> {
  const namespace = report.metadata?.namespace;
  if (!namespace || !isFalcoPolicyReport(report)) {
    return;
  }

  const pkg = await packageInNamespace(namespace);
  if (!pkg) {
    return;
  }

  const results = report.results ?? [];
  const currentEvents = [...new Set(results.map(result => policyReportEventId(namespace, result)))];
  const previousEvents = new Set(pkg.status?.idps?.processedEvents ?? []);
  const enabled = pkg.spec?.idps?.enabled === true;
  const hadQuarantines = (pkg.status?.idps?.quarantines?.length ?? 0) > 0;
  const hasActiveQuarantine = isPackageQuarantined(pkg);
  const quarantines =
    enabled || hasActiveQuarantine ? [...(pkg.status?.idps?.quarantines ?? [])] : [];
  const events: IdpsQuarantine["event"][] = [];
  const handled = new Set<string>();

  if (enabled) {
    for (const result of results) {
      const id = policyReportEventId(namespace, result);
      if (previousEvents.has(id) || handled.has(id) || !isBlockingResult(result)) {
        continue;
      }
      handled.add(id);
      const event = await quarantineResult(pkg, report, result, quarantines);
      if (event) {
        events.push(event);
      }
    }
  }

  const snapshotChanged =
    currentEvents.length !== previousEvents.size ||
    currentEvents.some(event => !previousEvents.has(event));
  const stateChanged = pkg.status?.idps?.enabled !== enabled;
  const quarantineChanged =
    events.length > 0 || (!enabled && hadQuarantines && !hasActiveQuarantine);
  if (!snapshotChanged && !stateChanged && !quarantineChanged) {
    return;
  }

  const nextQuarantines =
    events.length > 0
      ? quarantines.map(item =>
          item.state === IdpsState.Recovering ? { ...item, state: IdpsState.Quarantined } : item,
        )
      : quarantines;
  const nextIdps: IdpsStatus = {
    enabled,
    processedEvents: events.length > 0 ? [...previousEvents] : currentEvents,
    pendingEvents: events.length > 0 ? currentEvents : pkg.status?.idps?.pendingEvents,
    quarantines: nextQuarantines,
    recovery: events.length > 0 ? undefined : pkg.status?.idps?.recovery,
  };
  await patchIdpsStatus(pkg, nextIdps);

  if (events.length > 0) {
    try {
      await enforceIdpsQuarantine(pkg, namespace);
    } catch (err) {
      log.error(
        { err, namespace, package: pkg.metadata?.name },
        "IDPS quarantine enforcement remains pending",
      );
      return;
    }
    await patchIdpsStatus(pkg, {
      ...nextIdps,
      pendingEvents: [],
      processedEvents: currentEvents,
    });
    for (const event of events) {
      await writeEvent(pkg, {
        message: `Falco policy ${event.policy} quarantined network access for Pod ${event.pod}`,
        reason: "IdpsNetworkQuarantined",
        type: "Warning",
      });
    }
  }
}

export async function reconcilePendingIdpsEnforcement(pkg: UDSPackage): Promise<boolean> {
  const pendingEvents = pkg.status?.idps?.pendingEvents ?? [];
  const namespace = pkg.metadata?.namespace;
  if (pendingEvents.length === 0 || !namespace || !isPackageQuarantined(pkg)) {
    return false;
  }

  await waitForIdpsRetry(pkg);
  await enforceIdpsQuarantine(pkg, namespace);
  await patchIdpsStatus(pkg, {
    ...pkg.status?.idps,
    pendingEvents: [],
    processedEvents: pendingEvents,
    retryAt: undefined,
  });
  return true;
}

function recoverySelectors(pkg: UDSPackage): Record<string, string>[] {
  const quarantines = (pkg.status?.idps?.quarantines ?? []).filter(
    item => item.state === IdpsState.Quarantined || item.state === IdpsState.Recovering,
  );
  const selectors = quarantines.flatMap(item => {
    if (item.selector && Object.keys(item.selector).length > 0) {
      return [stableWorkloadSelector(pkg, item.selector)];
    }
    if (item.key === PACKAGE_WIDE_KEY) {
      return (pkg.spec?.network?.expose ?? [])
        .map(exposeSelector)
        .filter(selector => Object.keys(selector).length > 0);
    }
    return [];
  });

  return [...new Map(selectors.map(selector => [selectorKey(selector), selector])).values()];
}

async function removeRecoveryRequest(pkg: UDSPackage): Promise<void> {
  if (!(IDPS_RECOVER_ANNOTATION in (pkg.metadata?.annotations ?? {}))) {
    return;
  }
  await K8s(UDSPackage, {
    name: pkg.metadata!.name!,
    namespace: pkg.metadata!.namespace!,
  }).Patch([{ op: "remove", path: "/metadata/annotations/uds.dev~1idps-recover" }]);
  delete pkg.metadata!.annotations![IDPS_RECOVER_ANNOTATION];
}

async function beginRecovery(pkg: UDSPackage, pods: kind.Pod[]): Promise<IdpsRecovery> {
  const selectors = recoverySelectors(pkg);
  const eventPods = new Set(
    (pkg.status?.idps?.quarantines ?? [])
      .filter(item => item.state === IdpsState.Quarantined)
      .map(item => item.event.pod)
      .filter((name): name is string => Boolean(name)),
  );
  const affected = pods.filter(pod => {
    const labels = pod.metadata?.labels ?? {};
    return (
      eventPods.has(pod.metadata?.name ?? "") ||
      selectors.some(selector => matchesLabels(labels, selector))
    );
  });
  if (affected.length === 0) {
    log.info(pkg.metadata, "IDPS recovery found no remaining affected workload Pods");
  }

  const recovery: IdpsRecovery = {
    requestedAt: new Date(),
    observedPodUids: pods
      .map(pod => pod.metadata?.uid)
      .filter((uid): uid is string => Boolean(uid)),
    pods: affected.map(pod => ({
      controllerUid: controllerUid(pod),
      labels: replacementSelector(pod, selectors),
      name: pod.metadata!.name!,
      replacementRequired: requiresReplacement(pod),
      uid: pod.metadata!.uid!,
    })),
  };
  const quarantines = (pkg.status?.idps?.quarantines ?? []).map(item =>
    item.state === IdpsState.Quarantined ? { ...item, state: IdpsState.Recovering } : item,
  );
  await patchIdpsStatus(pkg, { ...pkg.status?.idps, quarantines, recovery });
  return recovery;
}

function replacementsReady(recovery: IdpsRecovery, pods: kind.Pod[]): boolean {
  const oldUids = new Set(recovery.pods.map(pod => pod.uid));
  if (pods.some(pod => oldUids.has(pod.metadata?.uid ?? ""))) {
    return false;
  }

  const observedUids = new Set(recovery.observedPodUids ?? recovery.pods.map(pod => pod.uid));
  const replacementPods = pods.filter(
    pod => !observedUids.has(pod.metadata?.uid ?? "") && isReady(pod),
  );
  const controllerGroups = new Map<string, number>();
  const selectorGroups = new Map<string, { count: number; selector: Record<string, string> }>();
  const namedPods: IdpsRecovery["pods"] = [];

  for (const previous of recovery.pods.filter(pod => pod.replacementRequired !== false)) {
    const selector = previous.labels ?? {};
    if (Object.keys(selector).length === 0) {
      if (previous.controllerUid) {
        controllerGroups.set(
          previous.controllerUid,
          (controllerGroups.get(previous.controllerUid) ?? 0) + 1,
        );
        continue;
      }
      namedPods.push(previous);
      continue;
    }
    const key = selectorKey(selector);
    const group = selectorGroups.get(key) ?? { count: 0, selector };
    group.count += 1;
    selectorGroups.set(key, group);
  }

  const selectorsReady = [...selectorGroups.values()].every(({ count, selector }) => {
    const readyCount = replacementPods.filter(pod =>
      matchesLabels(pod.metadata?.labels ?? {}, selector),
    ).length;
    return readyCount >= count;
  });
  const controllersReady = [...controllerGroups.entries()].every(([uid, count]) => {
    const readyCount = replacementPods.filter(pod => controllerUid(pod) === uid).length;
    return readyCount >= count;
  });
  const namedPodsReady = namedPods.every(previous =>
    replacementPods.some(pod => pod.metadata?.name === previous.name),
  );
  return controllersReady && selectorsReady && namedPodsReady;
}

export async function reconcileIdpsRecovery(pkg: UDSPackage): Promise<boolean> {
  const namespace = pkg.metadata?.namespace;
  if (!namespace) {
    return false;
  }

  const requested =
    pkg.metadata?.annotations?.[IDPS_RECOVER_ANNOTATION]?.toLowerCase() === IDPS_RECOVER_REQUESTED;
  let recovery = pkg.status?.idps?.recovery;
  if (!requested && !recovery) {
    return false;
  }

  if (!isPackageQuarantined(pkg)) {
    await removeRecoveryRequest(pkg);
    return true;
  }
  if ((pkg.status?.idps?.pendingEvents?.length ?? 0) > 0) {
    return true;
  }

  await waitForIdpsRetry(pkg);

  const podList = await K8s(kind.Pod).InNamespace(namespace).Get();
  if (!recovery) {
    recovery = await beginRecovery(pkg, podList.items);
  }

  await removeRecoveryRequest(pkg);

  const oldUids = new Set(recovery.pods.map(pod => pod.uid));
  const oldPods = podList.items.filter(pod => oldUids.has(pod.metadata?.uid ?? ""));
  if (oldPods.length > 0) {
    await enforceIdpsQuarantine(pkg, namespace);
    for (const pod of oldPods) {
      if (!pod.metadata?.deletionTimestamp) {
        await K8s(kind.Pod).Delete(pod);
      }
    }
    await scheduleIdpsContinuation(pkg);
    return true;
  }

  await istioResources(pkg, namespace);
  if (!recovery.networkRestoredAt) {
    const networkRestoredAt = new Date();
    const recoveredPkg = packageWithAcknowledgedQuarantines(pkg);
    await networkPolicies(
      recoveredPkg,
      namespace,
      pkg.spec?.network?.serviceMesh?.mode ?? Mode.Ambient,
    );
    recovery = { ...recovery, networkRestoredAt };
    await patchIdpsStatus(pkg, { ...pkg.status?.idps, recovery });
    return true;
  }

  if (!replacementsReady(recovery, podList.items)) {
    return true;
  }

  const acknowledgedAt = new Date();
  const quarantines = (pkg.status?.idps?.quarantines ?? []).map(item =>
    item.state === IdpsState.Recovering
      ? { ...item, state: IdpsState.Acknowledged, acknowledgedAt }
      : item,
  );
  const recoveringStatus = pkg.status;
  const recoveredIdps: IdpsStatus = {
    ...pkg.status?.idps,
    quarantines,
    recovery: undefined,
    retryAt: undefined,
  };
  const recoveredPkg = packageWithAcknowledgedQuarantines(pkg);
  try {
    await istioResources(recoveredPkg, namespace);
    await patchIdpsStatus(pkg, recoveredIdps);
  } catch (err) {
    pkg.status = recoveringStatus;
    try {
      await istioResources(pkg, namespace);
    } catch (rollbackErr) {
      log.error(
        { err: rollbackErr, namespace, package: pkg.metadata?.name },
        "Failed to restore quarantined routes after recovery failure",
      );
    }
    throw err;
  }
  await writeEvent(pkg, {
    message: "Restarted affected workloads and restored package network access",
    reason: "IdpsRecoveryComplete",
    type: "Normal",
  });
  return true;
}

export async function reconcilePodIdpsRecovery(pod: kind.Pod): Promise<void> {
  const namespace = pod.metadata?.namespace;
  if (!namespace || !isReady(pod)) {
    return;
  }
  const packageName = activeIdpsRecoveryPackages.get(namespace);
  if (!packageName) {
    return;
  }

  const pkg = await K8s(UDSPackage).InNamespace(namespace).Get(packageName);
  indexIdpsRecovery(pkg);
  if (!pkg.status?.idps?.recovery) {
    return;
  }
  try {
    await reconcileIdpsRecovery(pkg);
  } catch (err) {
    await scheduleIdpsRetry(pkg, err);
  }
}
