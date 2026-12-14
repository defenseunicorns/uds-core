/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { beforeEach, expect, it } from "vitest";
import { Expose, Protocol, Sso, UDSPackage } from "..";
import { hostPackage } from "../../fixtures/host-authentication";
import { getEffectiveRedirectUris, getFqdn } from "../../controllers/domain-utils";
import { validateHostAuthentication } from "./host-authentication";

const origin = `https://${getFqdn(hostPackage().spec!.network!.expose![0])}`;
let pkg: UDSPackage;
let browser: Sso;
beforeEach(() => {
  pkg = hostPackage();
  browser = pkg.spec!.sso![0];
});
it("defaults the callback and keeps native and application callbacks separate", () => {
  expect(getEffectiveRedirectUris(pkg, browser)).toEqual([origin + "/authservice/callback"]);
  browser.authservice!.host!.excludedRoutes = [
    { name: "git", methods: ["GET"], path: { suffix: "/info/refs" } },
    { name: "lfs", methods: ["POST"], path: { contains: ".git/info/lfs/" } },
  ];
  pkg.spec!.sso!.push({
    name: "native",
    clientId: "native",
    redirectUris: [origin + "/.well-known/app-callback"],
  });
  expect(validateHostAuthentication(pkg)).toBeUndefined();
  browser.authservice!.host!.excludedRoutes!.push({
    name: "callback",
    methods: ["GET"],
    path: { exact: "/authservice/callback" },
  });
  expect(validateHostAuthentication(pkg)).toMatch(/callback/);
});

it.each([
  "http://app.uds.dev/callback",
  "https://other.uds.dev/callback",
  "/callback;param=value",
  "/",
  "/logout",
  "/*",
  "/.well-known/uds-host-auth/callback",
  "/.well-known/uds-host-route/callback",
])("rejects callback %s", callback => {
  browser.redirectUris = [new URL(callback, origin).href];
  expect(validateHostAuthentication(pkg)).toMatch(/callback/);
});

it.each<[Partial<Sso>, RegExp]>([
  [{ redirectUris: [] }, /callback/],
  [{ clientId: "a".repeat(55) }, /63-character/],
])("rejects browser settings %j", (settings, error) => {
  Object.assign(browser, settings);
  expect(validateHostAuthentication(pkg)).toMatch(error);
});
it("rejects missing or duplicate host references", () => {
  pkg.spec!.sso!.push({ ...browser, clientId: "second" });
  expect(validateHostAuthentication(pkg)).toMatch(/one protecting client/);
  pkg.spec!.sso = [browser];
  pkg.spec!.network!.expose = [];
  expect(validateHostAuthentication(pkg)).toMatch(/exposeHost/);
});
it.each<Record<string, string>>([{}, { app: "web" }])(
  "rejects host authentication combined with enableAuthserviceSelector %j",
  selector => {
    browser.enableAuthserviceSelector = selector;
    expect(validateHostAuthentication(pkg)).toBe(
      "enableAuthserviceSelector cannot be combined with authservice.host.exposeHost",
    );
  },
);
it("rejects a shared Ambient waypoint", () => {
  pkg.spec!.sso!.push({
    name: "legacy",
    clientId: "browser-waypoint",
    enableAuthserviceSelector: { app: "other" },
  });
  expect(validateHostAuthentication(pkg)).toMatch(/distinct waypoint/);
});

it.each(["/metrics*", "/metrics/{**}"])("rejects monitor pattern %s", path => {
  pkg.spec!.monitor = [{ selector: { app: "web" }, portName: "http", targetPort: 80, path }];
  expect(validateHostAuthentication(pkg)).toMatch(/literal monitoring paths/);
});
it.each<Pick<Expose, "service" | "selector">>([
  { service: "web", selector: { app: "different" } },
  { service: "alias", selector: { tier: "backend" } },
])("rejects overlapping exposure %j", other => {
  pkg.spec!.network!.expose!.push({ ...other, host: "alternate", port: 80 });
  expect(validateHostAuthentication(pkg)).toMatch(/conflicts/);
});
it.each([
  "/authservice/callback",
  "/.well-known/uds-host-auth/callback",
  "/.well-known/uds-host-route/callback",
])("rejects conflicting app callback %s", path => {
  pkg.spec!.sso!.push({
    name: "app",
    clientId: "native",
    redirectUris: [origin + path],
  });
  expect(validateHostAuthentication(pkg)).toMatch(/overlaps/);
});
const samlCallback = origin + "/users/auth/saml/callback";
it.each<Partial<Sso>>([
  { redirectUris: [samlCallback] },
  { adminUrl: samlCallback },
  { attributes: { saml_assertion_consumer_url_post: samlCallback } },
  { attributes: { saml_assertion_consumer_url_redirect: samlCallback } },
])("checks SAML callback settings %j", settings => {
  browser.redirectUris = [samlCallback];
  pkg.spec!.sso!.push({ name: "GitLab", clientId: "saml", protocol: Protocol.Saml, ...settings });
  expect(validateHostAuthentication(pkg)).toMatch(/overlaps/);
  delete browser.redirectUris;
  expect(validateHostAuthentication(pkg)).toBeUndefined();
});
