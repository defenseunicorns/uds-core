/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import type { V1Pod } from "@kubernetes/client-node";
import { dump, loadAll } from "js-yaml";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  hostAuthenticationFixture,
  hostRequest,
  kubectl,
  wireHostRequest,
} from "./helpers/host-authentication";
import { checkInternalAccess } from "./helpers/host-internal-access";
import { checkIngressJwt } from "./helpers/host-ingress-jwt";
import { stripHostSessionCookie } from "./helpers/host-session-cookie";
import { Direction, Kind } from "../../src/uds-api/generated/package-v1alpha1";

test("matches policies for one protected Ambient pod", async ({ onTestFinished }) => {
  const fixture = hostAuthenticationFixture("ambient");
  const { ns, spec } = fixture;
  onTestFinished(async () => {
    await fixture.cleanup();
  }, 245000);
  spec.network.expose.splice(1);
  const selector = { app: "httpbin", version: "v1" };
  const monitor = { kind: Kind.PodMonitor, selector, portName: "http", targetPort: 80 };
  const packageSpec = { ...spec, monitor: [monitor] };
  await fixture.deploy(packageSpec);

  const owner = `uds/package=${ns}`;
  const [gateway, app] = await Promise.all([
    fixture.read("authorizationpolicies", owner, "istio-tenant-gateway"),
    fixture.read("authorizationpolicies,networkpolicies", owner),
  ]);
  const policies = [...gateway.items, ...app.items].map(({ apiVersion, kind, metadata, spec }) => {
    const { name, namespace } = metadata;
    return { apiVersion, kind, metadata: { name, namespace }, spec };
  });

  // Normalize generated names and their rule references together.
  let json = JSON.stringify(policies).replaceAll(ns, "host-auth-test");
  for (const { metadata } of policies) {
    const binding = metadata.name.match(
      /^(host-auth-[a-f0-9-]{36}-[a-f0-9]{16})-(browser|workload)$/,
    );
    if (!binding) continue;
    const alias = binding[2] === "browser" ? "host-auth-route" : "host-auth-binding";
    json = json.replaceAll(binding[1], alias);
  }
  const actual: unknown[] = JSON.parse(json);
  console.log(actual.map(policy => dump(policy)).join("---\n"));

  const expected = ["authorization-policies.yaml", "network-policies.yaml"].flatMap(file =>
    loadAll(readFileSync(resolve(__dirname, "fixtures/host-auth-ambient", file), "utf8")),
  );
  expect(actual).toHaveLength(expected.length);
  expect(actual).toEqual(expect.arrayContaining(expected));
}, 480000);

for (const mode of ["ambient", "sidecar"]) {
  describe.sequential(`native application authentication (${mode})`, () => {
    const fixture = hostAuthenticationFixture(mode);
    const { origin, basic, get, spec } = fixture;
    const routes = () =>
      fixture.read("virtualservices", "uds/for=host-auth").then(value => value.items);
    const authority = new URL(origin).hostname;
    // Retry fail-closed responses while the data plane converges after reconciliation.
    const waitForStatus = (
      path: string,
      expected: number[],
      headers?: Record<string, string>,
      previous: number[] = [],
    ) =>
      vi.waitUntil(async () => {
        const { status } = await wireHostRequest(origin, authority, { path, headers, http2: true });
        if (expected.includes(status)) return true;
        expect([...previous, 302, 303, 403, 503], path).toContain(status);
        return false;
      }, 30000);
    beforeAll(() => fixture.deploy(), 480000);
    afterAll(() => fixture.cleanup(), 245000);

    test("reconciles an update with zero application pods", async () => {
      const originalDescription = spec.network.expose[0].description;
      try {
        await fixture.kube(["scale", "deployment/httpbin", "--replicas=0"]);
        await fixture.kube(["wait", "pod", "-l", "app=httpbin", "--for=delete", "--timeout=120s"]);
        spec.network.expose[0].description = "reconcile without application endpoints";
        // Check the exact generation that converged before another watch event enqueues it.
        const pkg = await fixture.update();
        expect(pkg.status.phase).toBe("Ready");
        expect(pkg.status.observedGeneration).toBe(pkg.metadata.generation);
        const pods = await fixture.read("pods", "app=httpbin");
        expect(pods.items).toHaveLength(0);
      } finally {
        spec.network.expose[0].description = originalDescription;
        await fixture.kube(["scale", "deployment/httpbin", "--replicas=1"]);
        await fixture.kube(["rollout", "status", "deployment/httpbin", "--timeout=180s"]);
        await fixture.update();
      }
      await waitForStatus("/basic-auth/native/password", [200], { Authorization: basic });
      await waitForStatus("/", [302, 303]);
    }, 300000);

    test.todo(
      "never forwards the platform token to a replacement backend before its workload guard activates",
    );
    test.todo("keeps old protection effective while a withdrawn route is leaving gateway proxies");

    test("independently validates Authservice output at ingress", { timeout: 60000 }, async () => {
      await checkIngressJwt(fixture);
    });

    test("preserves app Bearer tokens and strips caller-supplied Core proof", async () => {
      expect(
        (await get("/bearer", { Authorization: "Bearer native-application-token" })).status,
      ).toBe(200);
      const response = await get("/headers", {
        Authorization: basic,
        "x-uds-machine-token": "spoofed",
        "x-uds-authservice-token": "Bearer spoofed",
        "x-uds-probe-key": "spoofed",
      });
      expect(response.status).toBe(200);
      const headers = new Headers((await response.json()).headers);
      expect(headers.get("Authorization")).toBe(basic);
      for (const name of ["x-uds-machine-token", "x-uds-authservice-token", "x-uds-probe-key"])
        expect(headers.has(name)).toBe(false);
    });
    test("strips the platform cookie at ingress independently of workload stripping", async () => {
      const pending = (await get("/")).headers.get("set-cookie")!.split(";")[0];
      const name = `__Host-${fixture.browser}-authservice-session-id-cookie`;
      expect(pending.split("=")[0]).toBe(name);
      const listed = await fixture.read("trafficextension", "uds/for=host-auth");
      const guard = listed.items.find(
        (item: { spec: { lua?: { inlineCode?: string } } }) => item.spec.lua?.inlineCode,
      );
      const original = guard.spec.lua.inlineCode;
      const cookieFilter = stripHostSessionCookie(fixture.browser);
      expect(original).toContain(cookieFilter);
      const marker = randomUUID();
      // The controller repairs drift on its own TrafficExtension. Observe what
      // arrived from ingress before the workload AUTHZ filter strips cookies.
      const observer = "cookie-boundary-" + marker;
      expect(guard.spec.phase).toBe("AUTHZ");
      try {
        await fixture.apply({
          apiVersion: guard.apiVersion,
          kind: "TrafficExtension",
          metadata: { namespace: fixture.ns, name: observer },
          spec: {
            ...guard.spec,
            phase: "AUTHN",
            lua: {
              inlineCode: `function envoy_on_request(handle)
  local headers = handle:headers()
  if headers:get(":authority") ~= ${JSON.stringify(authority)} or headers:get(":path") ~= "/headers" then return end
  local count = headers:getNumValues("cookie")
  local result = count == 0 and "empty" or "app"
  for i = 0, count - 1 do
    for pair in headers:getAtIndex("cookie", i):gmatch("[^;]+") do
      if pair:match("^%s*([^=;%s]+)%s*=") == ${JSON.stringify(name)} then result = "platform" end
    end
  end
  headers:replace("x-uds-test-cookie-boundary", "${marker}-" .. result)
end`,
            },
          },
        });
        await vi.waitFor(
          async () => {
            const response = await wireHostRequest(origin, authority, {
              path: "/headers",
              headers: {
                Cookie: ["app=first=a=b; " + pending, `app=second; ${name}-app=keep`],
                Authorization: basic,
              },
            });
            expect(response.status).toBe(200);
            const headers = new Headers((await response.json()).headers);
            expect(headers.get("x-uds-test-cookie-boundary")).toBe(marker + "-app");
            expect(
              headers
                .get("cookie")
                ?.split(";")
                .map(pair => pair.trim()),
            ).toEqual(["app=first=a=b", "app=second", `${name}-app=keep`]);
            expect(headers.get("authorization")).toBe(basic);
            const onlyPlatform = await get("/headers", { Cookie: pending });
            expect(onlyPlatform.status).toBe(200);
            const stripped = new Headers((await onlyPlatform.json()).headers);
            expect(stripped.get("x-uds-test-cookie-boundary")).toBe(marker + "-empty");
            expect(stripped.has("cookie")).toBe(false);
          },
          { timeout: 30000 },
        );
      } finally {
        await fixture.kube(["delete", "trafficextension", observer, "--ignore-not-found"]);
        await vi.waitFor(
          async () => {
            const response = await get("/headers");
            expect(response.status).toBe(200);
            expect(
              new Headers((await response.json()).headers).has("x-uds-test-cookie-boundary"),
            ).toBe(false);
          },
          { timeout: 30000 },
        );
      }
    }, 90000);
    test.each([false, true])(
      "preserves explicit default authority on the wire (HTTP/2=%s)",
      async http2 => {
        const host = new URL(origin).hostname;
        for (const authority of [host, host + ":443"]) {
          const response = await wireHostRequest(origin, authority, { http2 });
          expect([302, 303]).toContain(response.status);
          expect(new URL(response.headers.get("location")!).searchParams.get("redirect_uri")).toBe(
            origin + "/authservice/callback",
          );
          const native = await wireHostRequest(origin, authority, {
            http2,
            path: "/basic-auth/native/password",
            headers: { Authorization: basic },
          });
          expect(native.status).toBe(200);
          for (const Authorization of [undefined, "Basic aW52YWxpZDppbnZhbGlk"]) {
            const challenge = await wireHostRequest(origin, authority, {
              http2,
              path: "/basic-auth/native/password",
              headers: Authorization ? { Authorization } : {},
            });
            expect(challenge.status).toBe(401);
            expect(challenge.headers.get("www-authenticate")).toContain("Basic");
          }
        }
        const wrongPort = await wireHostRequest(origin, host + ":8443", {
          http2,
          path: "/headers",
          headers: { "x-forwarded-host": host, "x-forwarded-port": "443" },
        });
        expect(wrongPort.status).toBe(403);
        const sibling = await wireHostRequest(origin, fixture.ns + "-public.uds.dev", {
          http2,
          path: "/headers",
          headers: { Authorization: basic },
        });
        expect(sibling.status).toBe(421);
        const siblingHost = fixture.ns + "-public.uds.dev";
        const matchingSni = await wireHostRequest(`https://${siblingHost}`, siblingHost, {
          http2,
          path: "/headers",
          headers: { Authorization: basic, "x-uds-authservice-token": "spoofed" },
        });
        expect(matchingSni.status).toBe(200);
        const received = new Headers((await matchingSni.json()).headers);
        expect(received.get("authorization")).toBe(basic);
        expect(received.has("x-uds-authservice-token")).toBe(false);
      },
    );
    test("rejects reserved Core paths when a broad native exclusion matches", async () => {
      const original = spec.sso[0].authservice.host.excludedRoutes;
      spec.sso[0].authservice.host.excludedRoutes = [
        ...original,
        { name: "well-known", methods: ["GET", "POST"], path: { prefix: "/.well-known/" } },
      ];
      try {
        await fixture.update();
        await waitForStatus("/.well-known/openid-configuration", [404]);
        for (const path of [
          "/.well-known/uds-host-auth/anything",
          "/.well-known/uds-host-auth%2Fanything",
          "/.well-known/uds-host-route/anything",
          "/.well-known/uds-host-route%2Fanything",
        ]) {
          await waitForStatus(path, [403], { "x-uds-probe-key": "spoofed" });
        }
      } finally {
        spec.sso[0].authservice.host.excludedRoutes = original;
        await fixture.update();
      }
    }, 300000);
    test.each([false, true])(
      "matches Envoy-normalized paths with literal encoded separators (HTTP/2=%s)",
      { timeout: 60000 },
      async http2 => {
        const host = new URL(origin).hostname;
        const request = (path: string, method = "GET") =>
          wireHostRequest(origin, host, {
            http2,
            path,
            method,
            headers: {
              Authorization: basic,
              "x-uds-machine-token": "Bearer spoofed",
              "x-uds-authservice-token": "Bearer spoofed",
            },
          });
        for (const path of [
          "/basic-auth/native/password",
          "/basic-auth/native/%70assword",
          "/basic-auth//native/password",
          "/basic-auth/x/../native/password",
          "/basic-auth\\native/password",
          "/basic-auth/native%2Fpassword",
        ])
          await vi.waitFor(async () => expect((await request(path)).status, path).toBe(200), {
            timeout: 30000,
          });
        for (const path of [
          "/anything/notes%20today.md",
          "/anything/report%23draft.md",
          "/anything/file%2Etxt",
          "/anything/file-%C3%A9.md",
        ]) {
          const response = await request(path, "POST");
          expect(response.status, path).toBe(200);
          expect(new Headers((await response.json()).headers).get("authorization")).toBe(basic);
        }
        for (const [path, method] of [
          ["/"],
          ["/anything"],
          ["/basic-auth-extra/native/password"],
          ["/anything?path=/basic-auth/native/password"],
          ["/authservice/callback"],
          ["/logout"],
          ["/basic-auth/native/password", "POST"],
          ["/basic-auth%2Fnative/password"],
          ["/basic-auth/../anything"],
        ] as const) {
          const response = await request(path, method);
          expect([302, 303], `${method ?? "GET"} ${path}`).toContain(response.status);
          expect(new URL(response.headers.get("location")!).hostname).toBe("sso.uds.dev");
        }
        for (const path of [
          "/basic-auth/%252e%252e/anything",
          "/basic-auth/%2e%2e%2fanything",
          "/basic-auth/native/%5cpassword",
          "/basic-auth/native/%00password",
        ])
          expect((await request(path)).status, path).not.toBe(200);
        expect((await request("/basic-auth%252Fnative/password")).status).toBe(400);
        const echo = await wireHostRequest(origin, host, {
          http2,
          method: "POST",
          path: "/anything//normalized?keep=a%2Fb",
        });
        expect(echo.status).toBe(200);
        const body = await echo.json();
        expect(new URL(body.url).pathname).toBe("/anything/normalized");
        expect(body.args.keep).toBe("a/b");
      },
    );

    test("keeps credentials and raw URLs out of Core request logs", async () => {
      const since = new Date().toISOString();
      const marker = "credential-probe-" + randomUUID();
      const markers = [
        "authorization",
        "cookie",
        "query",
        "body",
        "path",
        "original",
        "code",
        "state",
        "request-id",
      ].map(kind => marker + "-" + kind);
      const headers = {
        Authorization: "Bearer " + markers[0],
        Cookie: "app-session=" + markers[1],
        "X-Envoy-Original-Path": "/" + markers[5],
        "X-Request-ID": markers[8],
        "Content-Type": "text/plain",
      };
      const response = await hostRequest(
        origin + "/anything/" + markers[4] + "?token=" + markers[2],
        {
          method: "POST",
          headers,
          body: markers[3],
        },
      );
      expect(response.status).toBe(200);
      const echo = await response.json();
      expect(echo.data === markers[3], "request body changed").toBe(true);
      expect(echo.args.token === markers[2], "query changed").toBe(true);
      expect(echo.url.includes(markers[4]), "path changed").toBe(true);
      expect(
        new Headers(echo.headers).get("authorization") === headers.Authorization,
        "app credential changed",
      ).toBe(true);
      expect(new Headers(echo.headers).get("cookie") === headers.Cookie, "app cookie changed").toBe(
        true,
      );
      const initial = await get("/");
      const cookie = initial.headers.get("set-cookie")?.split(";")[0];
      expect(Boolean(cookie), "Authservice did not issue a session cookie").toBe(true);
      const callback = await get("/authservice/callback?code=" + markers[6], { Cookie: cookie! });
      expect(callback.status).toBeGreaterThanOrEqual(400);
      const invalidState = await get(
        "/authservice/callback?code=" + markers[6] + "&state=" + markers[7],
        { Cookie: cookie! },
      );
      expect(invalidState.status).toBeGreaterThanOrEqual(400);
      const invalidQuery = await get(
        "/authservice/callback?code=" + markers[6] + "&state=" + markers[7] + "&invalid=%zz",
        { Cookie: cookie! },
      );
      expect(invalidQuery.status).toBeGreaterThanOrEqual(400);
      const malformed = await get("/anything/%00" + markers[4] + "?token=" + markers[2], headers);
      expect(malformed.status).toBeGreaterThanOrEqual(400);
      const denied = await get("/" + markers[4] + "?password=" + markers[2], headers);
      expect([302, 303]).toContain(denied.status);
      const readLogs = async (
        namespace: string,
        selector: string | undefined,
        container: string,
      ) => {
        const pods = await fixture.read("pods", selector, namespace);
        return (
          await Promise.all(
            pods.items.flatMap((pod: V1Pod) =>
              [...pod.spec!.containers, ...(pod.spec!.initContainers ?? [])]
                .filter(c => c.name === container)
                .map(c =>
                  fixture.kube(
                    ["logs", pod.metadata!.name!, "-c", c.name, "--since-time=" + since],
                    namespace,
                  ),
                ),
            ),
          )
        ).join("\n");
      };
      const records = (logs: string) =>
        logs.split("\n").flatMap(line => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        });
      await vi.waitFor(
        async () => {
          for (const [component, namespace, selector, container] of [
            ["ingress", "istio-tenant-gateway", "app=tenant-ingressgateway", "istio-proxy"],
            ["workload", fixture.ns, undefined, "istio-proxy"],
            ["Authservice", "authservice", "app.kubernetes.io/name=authservice", "authservice"],
          ] as const) {
            const logs = await readLogs(namespace, selector, container);
            expect(
              markers.some(value => logs.includes(value)),
              component + " leaked request data",
            ).toBe(false);
            expect(
              logs.includes(cookie!.split("=").slice(1).join("=")),
              component + " leaked session cookie",
            ).toBe(false);
            if (component === "Authservice")
              expect(logs.length > 0, "Authservice produced no request diagnostics").toBe(true);
            else
              expect(
                records(logs).some(
                  r =>
                    r.host === new URL(origin).hostname &&
                    r.exception === "body-echo" &&
                    Number(r.status) === 200,
                ),
                component + " did not produce a safe request record",
              ).toBe(true);
          }
        },
        { timeout: 30000, interval: 1000 },
      );
    }, 60000);
    test.each([
      { scenario: "an alternate host to the protected workload", alias: true },
      { scenario: "the protected host to an unprotected backend", alias: false },
    ])("rejects $scenario", { timeout: 120000 }, async ({ alias }) => {
      const name = "foreign-route";
      const host = alias ? fixture.ns + "-alias.uds.dev" : authority;
      const paths = alias ? ["/headers"] : ["/headers", "/anything"];
      expect((await get("/headers", { Authorization: basic })).status).toBe(200);
      if (alias) {
        const service = await fixture.read("service/httpbin");
        await fixture.apply({
          apiVersion: "v1",
          kind: "Service",
          metadata: { name, namespace: fixture.ns, labels: service.metadata.labels },
          spec: { selector: service.spec.selector, ports: service.spec.ports },
        });
      }
      try {
        await fixture.apply({
          apiVersion: "networking.istio.io/v1",
          kind: "VirtualService",
          metadata: { name, namespace: fixture.ns },
          spec: {
            hosts: [host],
            gateways: ["istio-tenant-gateway/tenant-gateway"],
            http: [
              {
                ...(!alias && { name, match: paths.map(exact => ({ uri: { exact } })) }),
                route: [
                  {
                    destination: {
                      host: `${alias ? name : "httpbin2"}.${fixture.ns}.svc.cluster.local`,
                      port: { number: 8000 },
                    },
                  },
                ],
              },
            ],
          },
        });
        for (const path of paths)
          await vi.waitFor(
            async () =>
              expect(
                (
                  await hostRequest(`https://${host}${path}`, {
                    headers: {
                      Authorization: basic,
                      "x-forwarded-client-cert":
                        "URI=spiffe://cluster.local/ns/istio-tenant-gateway/sa/tenant-ingressgateway",
                      "x-uds-authservice-token": "Bearer spoofed",
                      "x-uds-machine-token": "spoofed",
                    },
                  })
                ).status,
              ).toBe(403),
            { timeout: 30000 },
          );
      } finally {
        await fixture.kube(["delete", "virtualservice", name, "--ignore-not-found"]);
        if (alias) await fixture.kube(["delete", "service", name, "--ignore-not-found"]);
      }
      await waitForStatus("/headers", [200], { Authorization: basic });
    });

    test("restricts narrower internal ingress selectors only for Ambient host protection", async () => {
      const before = await fixture.readPackage();
      const changed = structuredClone(spec);
      changed.network.allow.push({
        direction: Direction.Ingress,
        selector: { app: "httpbin", version: "v1", release: "canary" },
        remoteNamespace: fixture.ns,
        port: 80,
      });
      const admission = fixture.update(changed, true);
      if (mode === "ambient")
        await expect(admission).rejects.toThrow(/network.allow\[\d+\].selector.*Service httpbin/);
      else await admission;
      expect((await fixture.readPackage()).metadata.generation).toBe(before.metadata.generation);
    });
    test("protects the published Service against removal and selector changes", async () => {
      await expect(kubectl(["delete", "service", "httpbin", "-n", fixture.ns])).rejects.toThrow();
      await expect(
        fixture.kube([
          "patch",
          "service",
          "httpbin",
          "--type=merge",
          "-p",
          JSON.stringify({ spec: { selector: { app: "httpbin2" } } }),
        ]),
      ).rejects.toThrow();
      await vi.waitFor(
        async () =>
          expect((await get("/basic-auth/native/password", { Authorization: basic })).status).toBe(
            200,
          ),
        { timeout: 30000 },
      );
    });
    test("rejects unsafe exception changes at admission", async () => {
      const changed = structuredClone(spec);
      changed.sso[0].authservice.host.excludedRoutes = [
        { name: "bad", methods: ["GET"], path: { prefix: "/" } },
      ];
      await expect(fixture.update(changed, true)).rejects.toThrow();
      const current = await fixture.readPackage();
      expect(current.spec.sso[0].authservice.host.excludedRoutes).toEqual(
        spec.sso[0].authservice.host.excludedRoutes,
      );
    });
    test.each([false, true])(
      "converges exception revocation and restoration (replace Service=%s)",
      async replace => {
        const originalExpose = structuredClone(spec.network.expose[0]);
        const originalRules = structuredClone(spec.sso[0].authservice.host.excludedRoutes);
        const service = await fixture.read(`service/${originalExpose.service}`);
        const previousName = (await routes())[0].metadata.name;
        const [route] = await routes();
        spec.network.expose[0].description = "renamed";
        await fixture.update();
        expect((await routes())[0].metadata.generation).toBe(route.metadata.generation);
        if (replace)
          await fixture.apply({
            apiVersion: "v1",
            kind: "Service",
            metadata: { name: "replacement", namespace: fixture.ns },
            spec: {
              selector: service.spec.selector,
              ports: [{ name: "http", port: 9000, targetPort: 80 }],
            },
          });
        try {
          if (replace)
            spec.network.expose[0] = { ...originalExpose, service: "replacement", port: 9000 };
          spec.sso[0].authservice.host.excludedRoutes = originalRules.filter(
            rule => rule.name !== "basic",
          );
          await fixture.update();
          await waitForStatus("/headers", [200], { Authorization: basic });
          await waitForStatus(
            "/basic-auth/native/password",
            [302, 303],
            { Authorization: basic },
            [200],
          );
          const current = await routes();
          expect(current).toHaveLength(1);
          expect(current[0].metadata.name).toBe(previousName);
          expect(current[0].spec.http[0].route[0].destination.port.number).toBe(
            replace ? 9000 : originalExpose.port,
          );
        } finally {
          spec.network.expose[0] = originalExpose;
          spec.sso[0].authservice.host.excludedRoutes = originalRules;
          await fixture.update();
          await waitForStatus("/basic-auth/native/password", [200], { Authorization: basic });
          if (replace)
            await fixture.kube(["delete", "service", "replacement", "--ignore-not-found"]);
        }
      },
      480000,
    );
    test("keeps internal network grants separate from public exceptions and validates supplied tokens", async () => {
      await checkInternalAccess(fixture, mode);
    }, 480000);
    test("withdraws the host and cleans up guards before unlocking Service deletion", async () => {
      spec.network.expose = spec.network.expose.filter(expose => expose.host !== fixture.ns);
      spec.sso = [];
      await fixture.update();
      await vi.waitFor(
        async () =>
          expect((await get("/basic-auth/native/password", { Authorization: basic })).status).toBe(
            404,
          ),
        { timeout: 30000 },
      );
      const policies = await fixture.read(
        "trafficextension,requestauthentication,telemetry",
        "uds/for=host-auth",
      );
      expect(policies.items).toHaveLength(0);
      await kubectl(["delete", "service", "httpbin", "-n", fixture.ns]);
    }, 300000);
  });
}
