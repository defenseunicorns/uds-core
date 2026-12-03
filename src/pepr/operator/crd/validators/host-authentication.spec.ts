/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { describe, expect, it } from "vitest";
import { Expose, Protocol, UDSPackage } from "..";
import { getEffectiveRedirectUris, getFqdn } from "../../controllers/domain-utils";
import { selectorsOverlap, validateHostAuthentication } from "./host-authentication";
import { MethodElement } from "../generated/package-v1alpha1";

function fixture() {
  const expose: Expose = {
    host: "gitlab",
    service: "webservice",
    port: 8181,
    selector: { app: "webservice" },
  };
  const pkg: UDSPackage = {
    spec: {
      network: { expose: [expose] },
      sso: [
        {
          name: "browser",
          clientId: "browser",
          authservice: { host: { exposeHost: "gitlab" } },
          redirectUris: [`https://${getFqdn(expose)}/callback`],
        },
      ],
    },
  };
  return { pkg, expose };
}

describe("host authentication admission", () => {
  it("treats an inherited JavaScript property as an absent Kubernetes label", () => {
    expect(selectorsOverlap({ constructor: "web" }, { tier: "backend" })).toBe(true);
    expect(selectorsOverlap({ constructor: "web" }, { constructor: "api" })).toBe(false);
  });
  it("accepts separate clients with an exact callback and audience", () => {
    const { pkg } = fixture();
    expect(validateHostAuthentication(pkg)).toBeUndefined();
  });
  it("generates the callback from the protected host when redirectUris is omitted", () => {
    const { pkg, expose } = fixture();
    delete pkg.spec!.sso![0].redirectUris;
    expect(getEffectiveRedirectUris(pkg, pkg.spec!.sso![0])).toEqual([
      `https://${getFqdn(expose)}/authservice/callback`,
    ]);
    expect(validateHostAuthentication(pkg)).toBeUndefined();
  });
  it("keeps an explicit callback as the override", () => {
    const { pkg, expose } = fixture();
    expect(getEffectiveRedirectUris(pkg, pkg.spec!.sso![0])).toEqual([
      `https://${getFqdn(expose)}/callback`,
    ]);
  });
  it("rejects an explicitly empty redirectUris list", () => {
    const { pkg } = fixture();
    pkg.spec!.sso![0].redirectUris = [];
    expect(validateHostAuthentication(pkg)).toMatch(/callback/);
  });
  it("rejects an app SSO route that collides with the generated callback", () => {
    const { pkg, expose } = fixture();
    delete pkg.spec!.sso![0].redirectUris;
    pkg.spec!.sso!.push({
      name: "app",
      clientId: "app-sso",
      redirectUris: [`https://${getFqdn(expose)}/authservice/callback`],
    });
    expect(validateHostAuthentication(pkg)).toMatch(/overlaps/);
  });
  it("rejects an exclusion that covers the generated callback", () => {
    const { pkg } = fixture();
    delete pkg.spec!.sso![0].redirectUris;
    pkg.spec!.sso![0].authservice!.host!.excludedRoutes = [
      { name: "callback", methods: [MethodElement.Get], path: { exact: "/authservice/callback" } },
    ];
    expect(validateHostAuthentication(pkg)).toMatch(/callback/);
  });
  it.each(["/metrics*", "/metrics/{**}"])("rejects protected monitor pattern %s", path => {
    const { pkg, expose } = fixture();
    pkg.spec!.monitor = [{ selector: expose.selector!, portName: "http", targetPort: 80, path }];
    expect(validateHostAuthentication(pkg)).toMatch(/literal monitoring paths/);
  });
  it.each([
    "http://gitlab.uds.dev/callback",
    "https://other.uds.dev/callback",
    "/",
    "/logout",
    "/*",
    "/.well-known/uds-host-auth/callback",
    "/.well-known/uds-host-route/callback",
  ])("rejects callback %s", callback => {
    const { pkg } = fixture();
    pkg.spec!.sso![0].redirectUris = [new URL(callback, pkg.spec!.sso![0].redirectUris![0]).href];
    expect(validateHostAuthentication(pkg)).toMatch(/callback/);
  });
  it.each(["/.well-known/uds-host-auth/callback", "/.well-known/uds-host-route/callback"])(
    "rejects an app SSO callback on Core probe path %s",
    path => {
      const { pkg } = fixture();
      pkg.spec!.sso!.push({
        name: "Native",
        clientId: "native",
        redirectUris: [new URL(path, pkg.spec!.sso![0].redirectUris![0]).href],
      });
      expect(validateHostAuthentication(pkg)).toMatch(/overlaps/);
    },
  );
  it("keeps other well-known callbacks and broad native matchers available", () => {
    const { pkg } = fixture();
    pkg.spec!.sso![0].authservice!.host!.excludedRoutes = [
      { name: "git", methods: [MethodElement.Get], path: { suffix: "/info/refs" } },
      { name: "lfs", methods: [MethodElement.Post], path: { contains: ".git/info/lfs/" } },
    ];
    pkg.spec!.sso!.push({
      name: "Native",
      clientId: "native",
      redirectUris: [new URL("/.well-known/app-callback", pkg.spec!.sso![0].redirectUris![0]).href],
    });
    expect(validateHostAuthentication(pkg)).toBeUndefined();
  });
  it.each<Pick<Expose, "service" | "selector">>([
    { service: "webservice", selector: { app: "different" } },
    { service: "alias", selector: { tier: "backend" } },
  ])("rejects an unprotected overlapping exposure", other => {
    const { pkg } = fixture();
    pkg.spec!.network!.expose!.push({ ...other, host: "alternate", port: 8181 });
    expect(validateHostAuthentication(pkg)).toMatch(/conflicts/);
  });
  it("rejects a shared waypoint for disjoint Ambient clients", () => {
    const { pkg } = fixture();
    pkg.spec!.sso!.push({
      name: "legacy",
      clientId: "browser-waypoint",
      enableAuthserviceSelector: { app: "legacy" },
    });
    expect(validateHostAuthentication(pkg)).toMatch(/distinct waypoint/);
  });
  it("rejects a waypoint name that exceeds the label length limit", () => {
    const { pkg } = fixture();
    pkg.spec!.sso![0].clientId = "a".repeat(55);
    expect(validateHostAuthentication(pkg)).toMatch(/63-character/);
  });
  it("rejects dangling references even with no exposures", () => {
    const { pkg } = fixture();
    pkg.spec!.network!.expose = [];
    expect(validateHostAuthentication(pkg)).toMatch(/exposeHost/);
  });
  it("rejects a second protecting client on one host", () => {
    const { pkg } = fixture();
    pkg.spec!.sso!.push({
      ...pkg.spec!.sso![0],
      clientId: "second-browser",
      redirectUris: [new URL("/second", pkg.spec!.sso![0].redirectUris![0]).href],
    });
    expect(validateHostAuthentication(pkg)).toMatch(/one protecting client/);
  });
  it.each([
    "redirectUris",
    "adminUrl",
    "saml_assertion_consumer_url_post",
    "saml_assertion_consumer_url_redirect",
  ])("rejects the native GitLab SAML callback declared through %s", field => {
    const { pkg, expose } = fixture();
    const callback = `https://${getFqdn(expose)}/users/auth/saml/callback`;
    pkg.spec!.sso![0].redirectUris = [callback];
    pkg.spec!.sso!.push({
      name: "GitLab",
      clientId: "gitlab-saml",
      protocol: Protocol.Saml,
      ...(field === "redirectUris"
        ? { redirectUris: [callback] }
        : field === "adminUrl"
          ? { adminUrl: callback }
          : { attributes: { [field]: callback } }),
    });
    expect(validateHostAuthentication(pkg)).toMatch(/overlaps/);
    pkg.spec!.sso![0].redirectUris = [`https://${getFqdn(expose)}/authservice/callback`];
    expect(validateHostAuthentication(pkg)).toBeUndefined();
  });
});
