/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { GenericKind, RegisterKind } from "kubernetes-fluent-client";

export interface PolicyReportResource {
  apiVersion?: string;
  kind?: string;
  name?: string;
  namespace?: string;
  uid?: string;
}

export interface PolicyReportTimestamp {
  nanos?: number;
  seconds?: number;
}

export interface PolicyReportResult {
  category?: string;
  message?: string;
  policy?: string;
  properties?: Record<string, string>;
  resources?: PolicyReportResource[];
  result?: string;
  rule?: string;
  scored?: boolean;
  severity?: string;
  source?: string;
  timestamp?: PolicyReportTimestamp;
}

export class PolicyReport extends GenericKind {
  results?: PolicyReportResult[];
}

RegisterKind(PolicyReport, {
  group: "wgpolicyk8s.io",
  version: "v1alpha2",
  kind: "PolicyReport",
  plural: "policyreports",
});
