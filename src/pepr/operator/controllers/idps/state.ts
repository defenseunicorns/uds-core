/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { createHash } from "node:crypto";

import { Expose, IdpsQuarantine, IdpsState, IstioVirtualService, UDSPackage } from "../../crd";
import { PolicyReport, PolicyReportResult } from "../../crd/policy-report-v1alpha2";

export const IDPS_STATE_ANNOTATION = "uds.dev/idps-state";
export const IDPS_EVENT_ID_ANNOTATION = "uds.dev/idps-event-id";
export const IDPS_POLICY_ANNOTATION = "uds.dev/idps-policy";
export const IDPS_PRIORITY_ANNOTATION = "uds.dev/idps-priority";
export const IDPS_SELECTOR_KEY_ANNOTATION = "uds.dev/idps-selector-key";
export const IDPS_RECOVER_ANNOTATION = "uds.dev/idps-recover";
export const IDPS_RECOVER_REQUESTED = "requested";
export const PACKAGE_WIDE_KEY = "*";
export const FALCO_POLICY_REPORT_NAME = "falco-policy-report";

export function exposeSelector(expose: Expose): Record<string, string> {
  return expose.selector ?? expose.podLabels ?? {};
}

export function isFalcoPolicyReport(report: PolicyReport): boolean {
  return report.metadata?.name === FALCO_POLICY_REPORT_NAME;
}

export function policyReportEventId(namespace: string, result: PolicyReportResult): string {
  const properties = Object.fromEntries(
    Object.entries(result.properties ?? {}).sort(([left], [right]) => left.localeCompare(right)),
  );
  const resources = [...(result.resources ?? [])].sort((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right)),
  );

  return createHash("sha256")
    .update(
      JSON.stringify({
        namespace,
        category: result.category,
        message: result.message,
        policy: result.policy,
        properties,
        resources,
        result: result.result,
        rule: result.rule,
        severity: result.severity,
        source: result.source,
        timestamp: result.timestamp,
      }),
    )
    .digest("hex");
}

export function selectorKey(selector: Record<string, string> = {}): string {
  const canonical = Object.entries(selector)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function isActiveIdpsState(state: IdpsState): boolean {
  return state === IdpsState.Quarantined || state === IdpsState.Recovering;
}

export function isPackageQuarantined(pkg: UDSPackage): boolean {
  return (pkg.status?.idps?.quarantines ?? []).some(item => isActiveIdpsState(item.state));
}

export function quarantineForExpose(pkg: UDSPackage, expose: Expose): IdpsQuarantine | undefined {
  const key = selectorKey(exposeSelector(expose));
  const applicable = (pkg.status?.idps?.quarantines ?? [])
    .filter(item => item.key === PACKAGE_WIDE_KEY || item.key === key)
    .sort((left, right) => {
      const leftTime = new Date(left.event.timestamp).getTime();
      const rightTime = new Date(right.event.timestamp).getTime();
      return rightTime - leftTime;
    });

  return (
    applicable.find(item => isActiveIdpsState(item.state)) ??
    applicable.find(item => item.state === IdpsState.Acknowledged)
  );
}

export function applyIdpsState(vs: IstioVirtualService, expose: Expose, pkg: UDSPackage): void {
  const quarantine = quarantineForExpose(pkg, expose);
  if (!quarantine) {
    return;
  }

  vs.metadata ??= {};
  vs.metadata.annotations = {
    ...vs.metadata.annotations,
    [IDPS_STATE_ANNOTATION]: quarantine.state.toLowerCase(),
    [IDPS_EVENT_ID_ANNOTATION]: quarantine.event.id,
    [IDPS_POLICY_ANNOTATION]: quarantine.event.policy,
    [IDPS_PRIORITY_ANNOTATION]: quarantine.event.priority,
    [IDPS_SELECTOR_KEY_ANNOTATION]: quarantine.key,
  };

  if (!isActiveIdpsState(quarantine.state)) {
    return;
  }

  vs.spec ??= {};
  vs.spec.http = [{ directResponse: { status: 503 } }];
  delete vs.spec.tls;
}
