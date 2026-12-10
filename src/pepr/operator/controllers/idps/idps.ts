/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { K8s, kind } from "pepr";

import { Component, setupLogger } from "../../../logger";
import { IdpsQuarantine, IdpsState, IstioVirtualService, UDSPackage } from "../../crd";
import { IdpsStatus } from "../../crd/generated/package-v1alpha1";
import { PolicyReport, PolicyReportResult } from "../../crd/policy-report-v1alpha2";
import { writeEvent } from "../../reconcilers";
import { istioResources } from "../istio/istio-resources";
import { matchesLabels } from "../istio/waypoint-utils";
import {
  IDPS_SELECTOR_KEY_ANNOTATION,
  IDPS_STATE_ANNOTATION,
  exposeSelector,
  isFalcoPolicyReport,
  PACKAGE_WIDE_KEY,
  policyReportEventId,
  selectorKey,
} from "./state";

const log = setupLogger(Component.OPERATOR_ISTIO);
// Falcosidekick maps Falco Alert to PolicyReport severity "high" and
// Falco Critical/Emergency to "critical". The output-side minimum priority
// prevents lower Falco priorities from reaching this report.
const BLOCKING_PRIORITIES = new Set(["critical", "high"]);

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
  try {
    const affectedPod = await K8s(kind.Pod).InNamespace(pod.namespace).Get(pod.name);
    const labels = affectedPod.metadata?.labels ?? {};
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
    return undefined;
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

  for (const target of targets) {
    const index = quarantines.findIndex(item => item.key === target.key);
    if (!shouldReplace(quarantines[index], event)) {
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

  if (!changed) {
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
  const initialized = pkg.status?.idps?.enabled === true;
  const enabled = pkg.spec?.idps?.enabled === true;
  const hadQuarantines = (pkg.status?.idps?.quarantines?.length ?? 0) > 0;
  const quarantines = enabled ? [...(pkg.status?.idps?.quarantines ?? [])] : [];
  const events: IdpsQuarantine["event"][] = [];
  const handled = new Set<string>();

  if (enabled && initialized) {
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
  const quarantineChanged = events.length > 0 || (!enabled && hadQuarantines);
  if (!snapshotChanged && !stateChanged && !quarantineChanged) {
    return;
  }

  await patchIdpsStatus(pkg, {
    enabled,
    processedEvents: currentEvents,
    quarantines,
  });

  if (events.length > 0) {
    await istioResources(pkg, namespace);
    for (const event of events) {
      await writeEvent(pkg, {
        message: `Falco policy ${event.policy} quarantined ingress for Pod ${event.pod}`,
        reason: "IdpsIngressQuarantined",
        type: "Warning",
      });
    }
  }
}

export async function acknowledgeIdpsQuarantine(vs: IstioVirtualService): Promise<void> {
  const annotations = vs.metadata?.annotations ?? {};
  if (annotations[IDPS_STATE_ANNOTATION]?.toLowerCase() !== "acknowledged") {
    return;
  }

  const packageName = vs.metadata?.labels?.["uds/package"];
  const namespace = vs.metadata?.namespace;
  const key = annotations[IDPS_SELECTOR_KEY_ANNOTATION];
  if (!packageName || !namespace || !key) {
    return;
  }

  const pkg = await K8s(UDSPackage).InNamespace(namespace).Get(packageName);
  if (!pkg.spec?.idps?.enabled) {
    return;
  }

  const quarantines = [...(pkg.status?.idps?.quarantines ?? [])];
  const index = quarantines.findIndex(item => item.key === key);
  if (index === -1 || quarantines[index].state !== IdpsState.Quarantined) {
    return;
  }

  quarantines[index] = {
    ...quarantines[index],
    state: IdpsState.Acknowledged,
    acknowledgedAt: new Date(),
  };
  await patchIdpsStatus(pkg, {
    ...pkg.status?.idps,
    enabled: true,
    quarantines,
  });
  await istioResources(pkg, namespace);
  await writeEvent(pkg, {
    message: `Restored ingress after acknowledgment of Falco policy ${quarantines[index].event.policy}`,
    reason: "IdpsIngressRestored",
    type: "Normal",
  });
}
