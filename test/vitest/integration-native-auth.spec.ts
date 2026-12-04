/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  hostAuthenticationFixture,
  hostRequest,
  kubectl,
  wireHostRequest,
} from "./helpers/host-authentication";
import { checkInternalAccess } from "./helpers/host-internal-access";
import { checkIngressJwt } from "./helpers/host-ingress-jwt";
import { stripHostSessionCookie } from "../../src/pepr/operator/controllers/keycloak/authservice/host-session-cookie";
import { Direction } from "../../src/pepr/operator/crd/generated/package-v1alpha1";

for (const mode of ["ambient", "sidecar"]) {
  describe.sequential(`native application authentication (${mode})`, () => {
    const fixture = hostAuthenticationFixture(mode);
    const { origin, basic, get, spec } = fixture;
    const routes = () =>
      kubectl([
        "get",
        "virtualservices",
        "-n",
        fixture.ns,
        "-l",
        "uds/for=host-auth",
        "-o",
        "json",
      ]).then(value => JSON.parse(value).items);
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
        await kubectl(["scale", "deployment/httpbin", "-n", fixture.ns, "--replicas=0"]);
        await kubectl([
          "wait",
          "pod",
          "-n",
          fixture.ns,
          "-l",
          "app=httpbin",
          "--for=delete",
          "--timeout=120s",
        ]);
        spec.network.expose[0].description = "reconcile without application endpoints";
        await fixture.update();
        const pkg = await fixture.readPackage();
        expect(pkg.status.phase).toBe("Ready");
        expect(pkg.status.observedGeneration).toBe(pkg.metadata.generation);
        const pods = JSON.parse(
          await kubectl(["get", "pods", "-n", fixture.ns, "-l", "app=httpbin", "-o", "json"]),
        );
        expect(pods.items).toHaveLength(0);
      } finally {
        spec.network.expose[0].description = originalDescription;
        await kubectl(["scale", "deployment/httpbin", "-n", fixture.ns, "--replicas=1"]);
        await kubectl([
          "rollout",
          "status",
          "deployment/httpbin",
          "-n",
          fixture.ns,
          "--timeout=180s",
        ]);
        await fixture.update();
      }
      await waitForStatus("/basic-auth/native/password", [200], { Authorization: basic });
      await waitForStatus("/", [302, 303]);
    }, 300000);

    test.todo(
      "never forwards the platform token to a replacement backend before its workload guard activates",
    );
    test.todo("keeps old protection effective while a withdrawn route is leaving gateway proxies");

    test("independently validates Authservice output at ingress", async () => {
      await checkIngressJwt(fixture.ns, origin, fixture.browser);
    });

    test("uses only the application's Basic credential", async () => {
      expect((await get("/basic-auth/native/password", { Authorization: basic })).status).toBe(200);
      const challenge = await get("/basic-auth/native/password");
      expect(challenge.status).toBe(401);
      expect(challenge.headers.get("www-authenticate")).toContain("Basic");
      expect(
        (await get("/basic-auth/native/password", { Authorization: "Basic aW52YWxpZDppbnZhbGlk" }))
          .status,
      ).toBe(401);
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
    test("removes a real pending platform cookie while preserving app cookie pairs", async () => {
      const login = await get("/");
      const pending = login.headers.get("set-cookie")!.split(";")[0];
      const name = pending.split("=")[0];
      expect(name).toBe(`__Host-${fixture.browser}-authservice-session-id-cookie`);
      const response = await wireHostRequest(origin, new URL(origin).hostname, {
        path: "/headers",
        headers: {
          Authorization: basic,
          Cookie: ["app=first=a=b; " + pending, `app=second; ${name}-app=keep`],
        },
      });
      expect(response.status).toBe(200);
      const received = new Headers((await response.json()).headers);
      const pairs = (received.get("cookie") ?? "").split(";").map(pair => pair.trim());
      expect(
        pairs.some(pair => pair.startsWith(name + "=")),
        "platform cookie reached app",
      ).toBe(false);
      expect(pairs).toEqual(["app=first=a=b", "app=second", `${name}-app=keep`]);
      expect(received.get("authorization")).toBe(basic);
      const onlyPlatform = await get("/headers", { Cookie: pending });
      expect(new Headers((await onlyPlatform.json()).headers).has("cookie")).toBe(false);
    });
    test("strips the platform cookie at ingress independently of workload stripping", async () => {
      const pending = (await get("/")).headers.get("set-cookie")!.split(";")[0];
      const listed = JSON.parse(
        await kubectl([
          "get",
          "trafficextension",
          "-n",
          fixture.ns,
          "-l",
          "uds/for=host-auth",
          "-o",
          "json",
        ]),
      );
      const guard = listed.items.find(
        (item: { spec: { lua?: { inlineCode?: string } } }) => item.spec.lua?.inlineCode,
      );
      const original = guard.spec.lua.inlineCode;
      const cookieFilter = stripHostSessionCookie(fixture.browser);
      expect(original).toContain(cookieFilter);
      const marker = randomUUID();
      const modified = original
        .replace(cookieFilter, "")
        .replace(
          "local headers = handle:headers()",
          `local headers = handle:headers()\n  headers:replace("x-uds-test-cookie-boundary", "${marker}")`,
        );
      const patch = (code: string) =>
        kubectl([
          "patch",
          "trafficextension",
          guard.metadata.name,
          "-n",
          fixture.ns,
          "--type=json",
          "-p",
          JSON.stringify([{ op: "replace", path: "/spec/lua/inlineCode", value: code }]),
        ]);
      try {
        await patch(modified);
        await vi.waitFor(
          async () => {
            const response = await get("/headers", {
              Cookie: pending + "; app-session=keep",
              Authorization: basic,
            });
            expect(response.status).toBe(200);
            const headers = new Headers((await response.json()).headers);
            // A unique echo proves this request used the filter with workload stripping disabled.
            expect(headers.get("x-uds-test-cookie-boundary")).toBe(marker);
            expect(headers.get("cookie")).toBe("app-session=keep");
            expect(headers.get("authorization")).toBe(basic);
          },
          { timeout: 30000 },
        );
      } finally {
        await patch(original);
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
    });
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
          const challenge = await wireHostRequest(origin, authority, {
            http2,
            path: "/basic-auth/native/password",
          });
          expect(challenge.status).toBe(401);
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
          headers: { Authorization: basic },
        });
        expect(matchingSni.status).toBe(200);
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
          "/.well-known/uds-host-route/" + "a".repeat(32),
        ]) {
          await waitForStatus(path, [403], { "x-uds-probe-key": "spoofed" });
        }
      } finally {
        spec.sso[0].authservice.host.excludedRoutes = original;
        await fixture.update();
      }
    }, 300000);
    test.each([
      "/",
      "/anything",
      "/basic-auth-extra/native/password",
      "/anything?path=/basic-auth/native/password",
      "/authservice/callback",
      "/logout",
    ])("protects non-exception %s", async path => {
      const response = await get(path, {
        Authorization: basic,
        "x-uds-machine-token": "Bearer spoofed",
        "x-uds-authservice-token": "Bearer spoofed",
      });
      expect([302, 303]).toContain(response.status);
      expect(new URL(response.headers.get("location")!).hostname).toBe("sso.uds.dev");
    });
    test("does not cross method/path pairs or treat queries as paths", async () => {
      const response = await hostRequest(origin + "/basic-auth/native/password", {
        method: "POST",
        headers: { Authorization: basic },
      });
      expect([302, 303]).toContain(response.status);
      await vi.waitFor(
        async () =>
          expect(
            (await get("/basic-auth/native/%70assword", { Authorization: basic })).status,
          ).toBe(200),
        { timeout: 30000 },
      );
      for (const path of [
        "/basic-auth/%252e%252e/anything",
        "/basic-auth/%2e%2e%2fanything",
        "/basic-auth/native/%5cpassword",
        "/basic-auth/native/%00password",
      ])
        expect((await get(path, { Authorization: basic })).status).not.toBe(200);
    });
    test.each([false, true])(
      "matches Envoy-normalized paths with literal encoded separators (HTTP/2=%s)",
      async http2 => {
        const host = new URL(origin).hostname;
        const request = (path: string) =>
          wireHostRequest(origin, host, { http2, path, headers: { Authorization: basic } });
        for (const path of [
          "/basic-auth/native/password",
          "/basic-auth//native/password",
          "/basic-auth/x/../native/password",
          "/basic-auth\\native/password",
          "/basic-auth/native%2Fpassword",
        ])
          await vi.waitFor(async () => expect((await request(path)).status, path).toBe(200), {
            timeout: 30000,
          });
        for (const path of ["/basic-auth%2Fnative/password", "/basic-auth/../anything"]) {
          const response = await request(path);
          expect([302, 303], path).toContain(response.status);
          expect(new URL(response.headers.get("location")!).hostname).toBe("sso.uds.dev");
        }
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
      const readLogs = async (namespace: string, selector?: string, container?: string) => {
        const pods = JSON.parse(
          await kubectl([
            "get",
            "pods",
            "-n",
            namespace,
            ...(selector ? ["-l", selector] : []),
            "-o",
            "json",
          ]),
        );
        const logs: string[] = [];
        for (const pod of pods.items) {
          for (const c of [...pod.spec.containers, ...(pod.spec.initContainers ?? [])].filter(
            (c: { name: string }) => c.name === (container ?? "istio-proxy"),
          ))
            logs.push(
              await kubectl([
                "logs",
                pod.metadata.name,
                "-n",
                namespace,
                "-c",
                c.name,
                "--since-time=" + since,
              ]),
            );
        }
        return logs.join("\n");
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
          ]) {
            const logs = await readLogs(namespace!, selector, container);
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
            if (component !== "Authservice")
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
      const secret = JSON.parse(
        await kubectl(["get", "secret", "authservice-uds", "-n", "authservice", "-o", "json"]),
      );
      const config = JSON.parse(Buffer.from(secret.data["config.json"], "base64").toString());
      expect(config.log_level).toBe("info");
    }, 60000);
    test("leaves unrelated tenant routes usable", async () => {
      const response = await hostRequest(`https://${fixture.ns}-public.uds.dev/headers`, {
        headers: { Authorization: basic, "x-uds-authservice-token": "spoofed" },
      });
      expect(response.status).toBe(200);
      const headers = new Headers((await response.json()).headers);
      expect(headers.get("Authorization")).toBe(basic);
      expect(headers.has("x-uds-authservice-token")).toBe(false);
    });
    test("rejects an alternate ingress route to the protected workload", async () => {
      const service = JSON.parse(
        await kubectl(["get", "service", "httpbin", "-n", fixture.ns, "-o", "json"]),
      );
      const alias = "native-auth-alias";
      const host = fixture.ns + "-alias.uds.dev";
      await fixture.apply({
        apiVersion: "v1",
        kind: "Service",
        metadata: { name: alias, namespace: fixture.ns, labels: service.metadata.labels },
        spec: { selector: service.spec.selector, ports: service.spec.ports },
      });
      try {
        await fixture.apply({
          apiVersion: "networking.istio.io/v1",
          kind: "VirtualService",
          metadata: { name: alias, namespace: fixture.ns },
          spec: {
            hosts: [host],
            gateways: ["istio-tenant-gateway/tenant-gateway"],
            http: [
              {
                route: [
                  {
                    destination: {
                      host: `${alias}.${fixture.ns}.svc.cluster.local`,
                      port: { number: 8000 },
                    },
                  },
                ],
              },
            ],
          },
        });
        await vi.waitFor(
          async () =>
            expect(
              (
                await hostRequest(`https://${host}/headers`, {
                  headers: {
                    Authorization: basic,
                    "x-forwarded-client-cert":
                      "URI=spiffe://cluster.local/ns/istio-tenant-gateway/sa/tenant-ingressgateway",
                  },
                })
              ).status,
            ).toBe(403),
          { timeout: 30000 },
        );
      } finally {
        await kubectl(["delete", "virtualservice", alias, "-n", fixture.ns, "--ignore-not-found"]);
        await kubectl(["delete", "service", alias, "-n", fixture.ns, "--ignore-not-found"]);
      }
      expect((await get("/headers", { Authorization: basic })).status).toBe(200);
    });
    test("rejects same-host routes to an unprotected backend", async () => {
      const name = "same-host-foreign";
      const host = new URL(origin).hostname;
      expect((await get("/headers", { Authorization: basic })).status).toBe(200);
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
                name,
                match: [{ uri: { exact: "/headers" } }, { uri: { exact: "/anything" } }],
                route: [
                  {
                    destination: {
                      host: `httpbin2.${fixture.ns}.svc.cluster.local`,
                      port: { number: 8000 },
                    },
                  },
                ],
              },
            ],
          },
        });
        for (const path of ["/headers", "/anything"])
          await vi.waitFor(
            async () =>
              expect(
                (
                  await get(path, {
                    Authorization: basic,
                    "x-uds-authservice-token": "Bearer spoofed",
                    "x-uds-machine-token": "spoofed",
                  })
                ).status,
              ).toBe(403),
            { timeout: 30000 },
          );
      } finally {
        await kubectl(["delete", "virtualservice", name, "-n", fixture.ns, "--ignore-not-found"]);
      }
      await vi.waitFor(
        async () => expect((await get("/headers", { Authorization: basic })).status).toBe(200),
        { timeout: 30000 },
      );
    });

    test("keeps internal network grants separate from public exceptions and validates supplied tokens", async () => {
      await checkInternalAccess(fixture, mode);
    }, 480000);
    test("restricts narrower internal ingress selectors only for Ambient host protection", async () => {
      const before = await fixture.readPackage();
      const changed = structuredClone(spec);
      changed.network.allow.push({
        direction: Direction.Ingress,
        selector: { app: "httpbin", version: "v1", release: "canary" },
        remoteNamespace: fixture.ns,
        port: 80,
      });
      const admission = kubectl([
        "patch",
        "package",
        fixture.ns,
        "-n",
        fixture.ns,
        "--type=merge",
        "--dry-run=server",
        "-p",
        JSON.stringify({ spec: changed }),
      ]);
      if (mode === "ambient")
        await expect(admission).rejects.toThrow(/network.allow\[\d+\].selector.*Service httpbin/);
      else await admission;
      expect((await fixture.readPackage()).metadata.generation).toBe(before.metadata.generation);
    });
    test("protects the published Service against removal and selector changes", async () => {
      await expect(kubectl(["delete", "service", "httpbin", "-n", fixture.ns])).rejects.toThrow();
      await expect(
        kubectl([
          "patch",
          "service",
          "httpbin",
          "-n",
          fixture.ns,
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
      await expect(
        kubectl([
          "patch",
          "package",
          fixture.ns,
          "-n",
          fixture.ns,
          "--type=merge",
          "-p",
          JSON.stringify({ spec: changed }),
        ]),
      ).rejects.toThrow();
      const current = await fixture.readPackage();
      expect(current.spec.sso[0].authservice.host.excludedRoutes).toEqual(
        spec.sso[0].authservice.host.excludedRoutes,
      );
    });
    test("rejects the retired workload readiness route", async () => {
      const [route] = await routes();
      expect((await get("/.well-known/uds-host-auth/" + route.spec.http[0].name)).status).toBe(403);
    });
    test("converges exception updates and revocations", async () => {
      const original = structuredClone(spec.sso[0].authservice.host.excludedRoutes);
      const [route] = await routes();
      spec.network.expose[0].description = "renamed";
      await fixture.update();
      expect((await routes())[0].metadata.generation).toBe(route.metadata.generation);
      spec.sso[0].authservice.host.excludedRoutes = original.filter(r => r.name !== "basic");
      await fixture.update();
      const path = "/basic-auth/native/password";
      const headers = { Authorization: basic };
      await waitForStatus(path, [302, 303], headers, [200]);
      await waitForStatus("/headers", [200], headers);
      spec.sso[0].authservice.host.excludedRoutes = original;
      await fixture.update();
      await waitForStatus(path, [200], headers);
    }, 300000);
    test("converges a Service and port change while revoking an exception", async () => {
      const originalExpose = structuredClone(spec.network.expose[0]);
      const originalRules = structuredClone(spec.sso[0].authservice.host.excludedRoutes);
      const service = JSON.parse(
        await kubectl(["get", "service", originalExpose.service, "-n", fixture.ns, "-o", "json"]),
      );
      const previousName = (await routes())[0].metadata.name;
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
        spec.network.expose[0] = {
          ...originalExpose,
          service: "replacement",
          port: 9000,
          description: "replacement route",
        };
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
        expect(current[0].spec.http[0].route[0].destination.port.number).toBe(9000);
      } finally {
        spec.network.expose[0] = originalExpose;
        spec.sso[0].authservice.host.excludedRoutes = originalRules;
        await fixture.update();
        await waitForStatus("/basic-auth/native/password", [200], { Authorization: basic });
        await kubectl(["delete", "service", "replacement", "-n", fixture.ns, "--ignore-not-found"]);
      }
    }, 480000);
    test("recovers from duplicate owned catch-all routes", async () => {
      const [original] = await routes();
      const duplicate = {
        ...original,
        metadata: {
          name: original.metadata.name + "-copy",
          namespace: fixture.ns,
          labels: original.metadata.labels,
          ownerReferences: original.metadata.ownerReferences,
        },
      };
      await fixture.apply(duplicate);
      spec.network.expose[0].description = "recover duplicate routes";
      await fixture.update();
      expect(await routes()).toHaveLength(1);
      expect([302, 303]).toContain((await get("/")).status);
      await vi.waitFor(
        async () =>
          expect((await get("/basic-auth/native/password", { Authorization: basic })).status).toBe(
            200,
          ),
        { timeout: 30000 },
      );
    }, 300000);
    test.skipIf(process.env.NATIVE_AUTH_KEEP_FIXTURES === "true")(
      "withdraws the host and cleans up guards before unlocking Service deletion",
      async () => {
        spec.network.expose = spec.network.expose.filter(expose => expose.host !== fixture.ns);
        spec.sso = [];
        await fixture.update();
        await vi.waitFor(
          async () =>
            expect(
              (await get("/basic-auth/native/password", { Authorization: basic })).status,
            ).toBe(404),
          { timeout: 30000 },
        );
        const policies = JSON.parse(
          await kubectl([
            "get",
            "trafficextension,requestauthentication,telemetry",
            "-n",
            fixture.ns,
            "-l",
            "uds/for=host-auth",
            "-o",
            "json",
          ]),
        );
        expect(policies.items).toHaveLength(0);
        await kubectl(["delete", "service", "httpbin", "-n", fixture.ns]);
      },
      300000,
    );
  });
}
