/**
 * Copyright 2024-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

// Keep API model registration and requests on the same client instance when
// this SDK is consumed from a separately installed tooling package.
export { K8s, kind } from "kubernetes-fluent-client";

export {
  Allow,
  Direction,
  Expose,
  ExposeProtocol,
  Monitor,
  Phase,
  StatusObject as PkgStatus,
  RemoteGenerated,
  RemoteProtocol,
  SsoProtocol as Protocol,
  Sso,
  Package as UDSPackage,
} from "./generated/package-v1alpha1";

// Type for the standard gateways
export enum Gateway {
  Tenant = "tenant",
  Admin = "admin",
  Passthrough = "passthrough",
}

export {
  ExemptionElement,
  Matcher,
  Kind as MatcherKind,
  Policy,
  Exemption as UDSExemption,
} from "./generated/exemption-v1alpha1";

export {
  Attributes,
  ClusterConfig,
  Name as ClusterConfigName,
  CABundle as ConfigCABundle,
  Expose as ConfigExpose,
  Phase as ConfigPhase,
  Policy as ConfigPolicy,
  Networking,
} from "./generated/clusterconfig-v1alpha1";

export {
  HTTP as IstioHTTP,
  HTTPRoute as IstioHTTPRoute,
  Tl as IstioTLS,
  VirtualService as IstioVirtualService,
} from "./generated/istio/virtualservice-v1";

export {
  Endpoint as IstioEndpoint,
  Location as IstioLocation,
  Port as IstioPort,
  Resolution as IstioResolution,
  ServiceEntry as IstioServiceEntry,
} from "./generated/istio/serviceentry-v1";

export {
  PodMetricsEndpoint as PodMonitorEndpoint,
  Scheme as PodMonitorScheme,
  PodMonitor as PrometheusPodMonitor,
} from "./generated/prometheus/podmonitor-v1";

export {
  ServiceMonitor as PrometheusServiceMonitor,
  Endpoint as ServiceMonitorEndpoint,
  Scheme as ServiceMonitorScheme,
} from "./generated/prometheus/servicemonitor-v1";

export { Probe as PrometheusProbe } from "./generated/prometheus/probe-v1";

export {
  Action as IstioAction,
  AuthorizationPolicy as IstioAuthorizationPolicy,
} from "./generated/istio/authorizationpolicy-v1";
export { RequestAuthentication as IstioRequestAuthentication } from "./generated/istio/requestauthentication-v1";

export {
  Gateway as IstioGateway,
  Server as IstioServer,
  Mode as IstioTLSMode,
} from "./generated/istio/gateway-v1";

export {
  OutboundTrafficPolicyMode as IstioOutboundTrafficPolicyMode,
  Sidecar as IstioSidecar,
} from "./generated/istio/sidecar-v1";

export {
  K8SGateway as K8sGateway,
  FluffyFrom as K8sGatewayFromType,
} from "./generated/k8s/gateway-v1";

export { K8SGatewayClass as K8sGatewayClass } from "./generated/k8s/gatewayclass-v1";

export { UDPRoute as K8sUDPRoute } from "./generated/k8s/udproute-v1";

export { EnvoyFilter as IstioEnvoyFilter } from "./generated/istio/envoyfilter-v1alpha3";

export { Telemetry as IstioTelemetry } from "./generated/istio/telemetry-v1";
