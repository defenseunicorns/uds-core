/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { Expose, Gateway, Sso, UDSPackage } from "../crd";
import { UDSConfig } from "./config/config";

/**
 * Get the FQDN for an expose entry based on host, domain, and gateway
 *
 * @param expose The expose entry
 * @returns The fully qualified domain name
 */
export function getFqdn(expose: Expose): string {
  const { gateway = Gateway.Tenant, host } = expose;

  // Get the correct domain based on gateway or custom domain
  let domain = UDSConfig.domain;
  if (expose.domain) {
    domain = expose.domain;
  } else if (gateway === Gateway.Admin || gateway.includes("admin")) {
    domain = UDSConfig.adminDomain;
  }

  // Add the host to the domain, unless this is the reserved root domain host (`.`)
  return host === "." ? domain : `${host}.${domain}`;
}

/** Use the selected host's callback unless a host Authservice client specifies one. */
export function getEffectiveRedirectUris(pkg: UDSPackage, client: Sso): string[] | undefined {
  if (!client.authservice?.host || client.redirectUris !== undefined) return client.redirectUris;
  const expose = pkg.spec?.network?.expose?.find(
    entry => entry.host === client.authservice?.host?.exposeHost,
  );
  return expose ? [`https://${getFqdn(expose)}/authservice/callback`] : undefined;
}

/**
 * Get a unique index key for an expose entry that distinguishes by both gateway and FQDN.
 * Two expose entries only conflict if they share the same gateway AND the same FQDN.
 *
 * @param expose The expose entry
 * @returns A compound key in the form "gateway:fqdn"
 */
export function getExposureKey(expose: Expose): string {
  const gateway = (expose.gateway ?? Gateway.Tenant).toLowerCase();
  return `${gateway}:${getFqdn(expose).toLowerCase()}`;
}
