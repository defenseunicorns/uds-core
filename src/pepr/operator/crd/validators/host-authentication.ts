/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { Gateway, Sso, UDSPackage } from "..";
import { getEffectiveRedirectUris, getFqdn } from "../../controllers/domain-utils";
import { getWaypointName, selectorsOverlap } from "../../controllers/istio/waypoint-utils";
import { validateNativeAuthExceptions } from "../../controllers/keycloak/authservice/native-auth";
import { Mode } from "../generated/package-v1alpha1";
import { isHostProbePath } from "../../controllers/keycloak/authservice/host-probe-paths";

export function hostAuthSelectorConflict(clients: Sso[]): string | undefined {
  if (
    clients.some(
      client =>
        client.authservice?.host?.exposeHost !== undefined &&
        client.enableAuthserviceSelector !== undefined,
    )
  ) {
    return "enableAuthserviceSelector cannot be combined with authservice.host.exposeHost";
  }
}

function callbackConflict(client: Sso, callback: URL) {
  const routes = [...(client.redirectUris ?? [])];
  if (client.protocol === "saml") {
    const attributes = client.attributes ?? {};
    routes.push(
      client.adminUrl ?? "",
      ...[
        "saml_assertion_consumer_url_post",
        "saml_assertion_consumer_url_redirect",
        "saml_single_logout_service_url_post",
        "saml_single_logout_service_url_redirect",
      ].map(key => attributes[key]),
    );
  }
  return routes.some(route => {
    if (!route || !URL.canParse(route, client.rootUrl)) return false;
    const url = new URL(route, client.rootUrl);
    const path = url.pathname.replace(/\/{2,}/g, "/");
    return (
      url.origin === callback.origin &&
      (path === callback.pathname || path === "/logout" || isHostProbePath(path))
    );
  });
}

export function validateHostAuthentication(pkg: UDSPackage): string | undefined {
  const hosts = pkg.spec?.network?.expose ?? [];
  const clients = pkg.spec?.sso ?? [];
  const selectorConflict = hostAuthSelectorConflict(clients);
  if (selectorConflict) return selectorConflict;
  const protectedHosts = new Set<string>();
  for (const browser of clients.filter(client => client.authservice)) {
    const host = browser.authservice!.host!.exposeHost;
    const matches = hosts.filter(e => e.host === host);
    const [expose] = matches;
    if (!host || matches.length !== 1 || protectedHosts.has(host)) {
      return "Each authservice.host.exposeHost must identify exactly one exposure and one protecting client in this Package";
    }
    const { selector } = expose;
    protectedHosts.add(host);
    if (
      !expose.service ||
      !expose.port ||
      !selector ||
      !Object.keys(selector).length ||
      (expose.gateway && expose.gateway !== Gateway.Tenant) ||
      expose.domain ||
      host.includes("*") ||
      (expose.protocol && expose.protocol !== "HTTP") ||
      expose.advancedHTTP ||
      expose.match ||
      expose.uptime
    ) {
      return "Host authentication requires a tenant HTTP Service exposure without advanced routing or uptime checks";
    }
    if (
      pkg.spec?.monitor?.some(
        ({ path, podSelector, selector: monitorSelector }) =>
          path &&
          /^\*|\*$|\{\*\*?\}/.test(path) &&
          selectorsOverlap(selector, podSelector ?? monitorSelector),
      )
    ) {
      return "Host authentication requires literal monitoring paths";
    }
    const fqdn = getFqdn(expose);
    if (
      browser.publicClient ||
      browser.protocol === "saml" ||
      browser.standardFlowEnabled === false ||
      browser.serviceAccountsEnabled ||
      browser.enabled === false ||
      browser.clientAuthenticatorType === "client-jwt" ||
      !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(browser.clientId)
    ) {
      return "Host authentication requires a confidential browser client with the standard flow enabled";
    }
    if (pkg.spec?.network?.serviceMesh?.mode !== Mode.Sidecar) {
      const waypoint = getWaypointName(browser.clientId);
      if (waypoint.length > 63)
        return "The Authservice waypoint name must fit in a 63-character Kubernetes label";
      if (
        clients.some(
          other =>
            other !== browser &&
            (other.authservice || other.enableAuthserviceSelector) &&
            other.clientId?.trim() &&
            getWaypointName(other.clientId) === waypoint,
        )
      ) {
        return "Each Ambient Authservice client must have a distinct waypoint name";
      }
    }
    const raw = getEffectiveRedirectUris(pkg, browser)?.[0];
    const uri = raw && URL.canParse(raw) ? new URL(raw) : undefined;
    if (
      !uri ||
      uri.origin !== `https://${fqdn}` ||
      raw !== uri.origin + uri.pathname ||
      uri.pathname === "/" ||
      uri.pathname === "/logout" ||
      isHostProbePath(uri.pathname) ||
      /[%*;]|\/\//.test(uri.pathname)
    ) {
      return "First browser redirect URI must be an exact HTTPS callback on the exposed host, distinct from /, /logout, and Core probe paths";
    }
    const exceptionError = validateNativeAuthExceptions(
      browser.authservice!.host!.excludedRoutes ?? [],
      uri.pathname,
    );
    if (exceptionError) return exceptionError;
    if (clients.some(other => other !== browser && callbackConflict(other, uri))) {
      return "Authservice callback or /logout overlaps another SSO client's application route";
    }
    if (
      clients.some(
        s => s.enableAuthserviceSelector && selectorsOverlap(s.enableAuthserviceSelector, selector),
      ) ||
      hosts.some(
        other =>
          other !== expose &&
          (other.service === expose.service ||
            (other.selector && selectorsOverlap(other.selector, selector)) ||
            getFqdn(other) === fqdn),
      )
    ) {
      return "Host authentication conflicts with another exposure or Authservice selector";
    }
  }
}
