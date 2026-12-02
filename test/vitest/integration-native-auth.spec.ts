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
import { checkIngressJwt } from "./helpers/host-ingress-jwt";
import { Direction } from "../../src/pepr/operator/crd/generated/package-v1alpha1";

for (const mode of ["ambient", "sidecar"]) {
  describe.sequential(`native application authentication (${mode})`, () => {
    const fixture = hostAuthenticationFixture(mode);
    const { origin, basic, get, spec } = fixture;
    beforeAll(() => fixture.deploy(), 480000);
    afterAll(() => fixture.cleanup(), 245000);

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
    test("keeps Core probe paths private when a broad native exception matches", async () => {
      const original = spec.sso[0].authservice.nativeAuthExceptions;
      spec.sso[0].authservice.nativeAuthExceptions = [
        ...original,
        { name: "well-known", methods: ["GET", "POST"], path: { prefix: "/.well-known/" } },
      ];
      try {
        await fixture.update();
        for (const path of [
          "/.well-known/uds-host-auth/anything",
          "/.well-known/uds-host-auth%2Fanything",
          "/.well-known/uds-host-route/anything",
          "/.well-known/uds-host-route%2Fanything",
          "/.well-known/uds-host-route/" + "a".repeat(32),
        ]) {
          const response = await get(path, { "x-uds-probe-key": "spoofed" });
          expect(response.status, path).toBe(403);
        }
        await vi.waitFor(
          async () => expect((await get("/.well-known/openid-configuration")).status).toBe(404),
          { timeout: 30000 },
        );
      } finally {
        spec.sso[0].authservice.nativeAuthExceptions = original;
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
      expect((await get("/basic-auth/native/%70assword", { Authorization: basic })).status).toBe(
        200,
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
          expect((await request(path)).status, path).toBe(200);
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

    test("binds internal native access to the granted service account despite independent connectivity", async () => {
      const original = spec.network.allow;
      const grant = {
        direction: Direction.Ingress,
        selector: { app: "httpbin" },
        remoteNamespace: fixture.ns,
        remoteSelector: { "native-test": "true" },
        port: 80,
        remoteServiceAccount: undefined as string | undefined,
      };
      spec.network.allow = [grant];
      const deployment = JSON.parse(
        await kubectl(["get", "deployment", "httpbin", "-n", fixture.ns, "-o", "json"]),
      );
      const names = ["native-allowed", "native-other"];
      const query = async (name: string, path: string) => {
        const url = `http://httpbin.${fixture.ns}.svc.cluster.local:8000${path}`;
        const code = `import urllib.request,urllib.error\nr=urllib.request.Request(${JSON.stringify(url)},headers={'Authorization':${JSON.stringify(basic)}})\ntry:\n x=urllib.request.urlopen(r,timeout=10); print(x.status)\nexcept urllib.error.HTTPError as e: print(e.code)`;
        return Number(
          (
            await kubectl([
              "exec",
              name,
              "-n",
              fixture.ns,
              "-c",
              "httpbin",
              "--",
              "python3",
              "-c",
              code,
            ])
          ).trim(),
        );
      };
      try {
        await fixture.update();
        for (const name of names) {
          await fixture.apply({
            apiVersion: "v1",
            kind: "ServiceAccount",
            metadata: { name, namespace: fixture.ns },
          });
          await fixture.apply({
            apiVersion: "v1",
            kind: "Pod",
            metadata: {
              name,
              namespace: fixture.ns,
              labels: { app: "native-client", "native-test": "true", "zarf.dev/agent": "ignore" },
            },
            spec: {
              ...deployment.spec.template.spec,
              serviceAccountName: name,
              // The injected Istio containers also pull from Zarf's authenticated registry in CI.
              ...(!process.env.NATIVE_AUTH_TEST_IMAGE && {
                imagePullSecrets: [{ name: "private-registry" }],
              }),
            },
          });
        }
        // Supply independent L4 and mesh ALLOW rules to both callers. Core's DENY boundary must still distinguish them.
        for (const direction of ["Ingress", "Egress"]) {
          await fixture.apply({
            apiVersion: "networking.k8s.io/v1",
            kind: "NetworkPolicy",
            metadata: { name: "native-client-" + direction.toLowerCase(), namespace: fixture.ns },
            spec: { podSelector: {}, policyTypes: [direction], [direction.toLowerCase()]: [{}] },
          });
        }
        await fixture.apply({
          apiVersion: "security.istio.io/v1",
          kind: "AuthorizationPolicy",
          metadata: { name: "native-client-connectivity", namespace: fixture.ns },
          spec: {
            ...(mode === "sidecar"
              ? { selector: { matchLabels: { app: "httpbin" } } }
              : {
                  targetRefs: [
                    {
                      group: "gateway.networking.k8s.io",
                      kind: "Gateway",
                      name: fixture.browser + "-waypoint",
                    },
                  ],
                }),
            action: "ALLOW",
            rules: [
              {
                from: [
                  {
                    source: {
                      principals: names.map(name => `cluster.local/ns/${fixture.ns}/sa/${name}`),
                    },
                  },
                ],
              },
            ],
          },
        });
        for (const name of names)
          await kubectl([
            "wait",
            "pod/" + name,
            "-n",
            fixture.ns,
            "--for=condition=Ready",
            "--timeout=120s",
          ]);
        for (const name of names)
          await vi.waitFor(
            async () => expect(await query(name, "/basic-auth/native/password")).toBe(403),
            { timeout: 30000 },
          );
        grant.remoteServiceAccount = "native-allowed";
        await fixture.update();
        await vi.waitFor(
          async () =>
            expect(await query("native-allowed", "/basic-auth/native/password")).toBe(200),
          { timeout: 30000 },
        );
        expect(await query("native-other", "/basic-auth/native/password")).toBe(403);
        expect(await query("native-allowed", "/anything")).toBe(403);
      } finally {
        spec.network.allow = original;
        await fixture.update();
        await kubectl([
          "delete",
          "authorizationpolicy",
          "native-client-connectivity",
          "-n",
          fixture.ns,
          "--ignore-not-found",
        ]);
        await kubectl([
          "delete",
          "networkpolicy",
          "native-client-ingress",
          "native-client-egress",
          "-n",
          fixture.ns,
          "--ignore-not-found",
        ]);
        for (const name of names)
          await kubectl([
            "delete",
            "pod",
            name,
            "-n",
            fixture.ns,
            "--ignore-not-found",
            "--wait=false",
          ]);
      }
    }, 480000);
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
      changed.sso[0].authservice.nativeAuthExceptions = [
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
      expect(current.spec.sso[0].authservice.nativeAuthExceptions).toEqual(
        spec.sso[0].authservice.nativeAuthExceptions,
      );
    });
    test("requires private proof for the reserved workload readiness route", async () => {
      const pkg = await fixture.readPackage();
      const route = `uds-host-auth-${pkg.metadata.uid}-${pkg.metadata.generation}-0`;
      expect((await get("/.well-known/uds-host-auth/" + route)).status).toBe(403);
    });
    test("keeps old protection while changing and revoking exceptions", async () => {
      const original = structuredClone(spec.sso[0].authservice.nativeAuthExceptions);
      spec.network.expose[0].description = "renamed during revocation";
      spec.sso[0].authservice.nativeAuthExceptions = original.filter(r => r.name !== "basic");
      await fixture.update();
      await vi.waitFor(
        async () =>
          expect([302, 303]).toContain(
            (await get("/basic-auth/native/password", { Authorization: basic })).status,
          ),
        { timeout: 30000 },
      );
      expect((await get("/headers", { Authorization: basic })).status).toBe(200);
      spec.sso[0].authservice.nativeAuthExceptions = original;
      await fixture.update();
      await vi.waitFor(
        async () =>
          expect((await get("/basic-auth/native/password", { Authorization: basic })).status).toBe(
            200,
          ),
        { timeout: 30000 },
      );
    }, 300000);
    test("converges a Service and port change while revoking an exception", async () => {
      const originalExpose = structuredClone(spec.network.expose[0]);
      const originalRules = structuredClone(spec.sso[0].authservice.nativeAuthExceptions);
      const service = JSON.parse(
        await kubectl(["get", "service", originalExpose.service, "-n", fixture.ns, "-o", "json"]),
      );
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
        spec.sso[0].authservice.nativeAuthExceptions = originalRules.filter(
          rule => rule.name !== "basic",
        );
        await fixture.update();
        expect(
          (await get("/basic-auth/native/password", { Authorization: basic })).status,
        ).not.toBe(200);
        await vi.waitFor(
          async () =>
            expect([302, 303]).toContain(
              (await get("/basic-auth/native/password", { Authorization: basic })).status,
            ),
          { timeout: 30000 },
        );
        await vi.waitFor(
          async () => expect((await get("/headers", { Authorization: basic })).status).toBe(200),
          { timeout: 30000 },
        );
        const current = await routes();
        expect(current).toHaveLength(1);
        expect(current[0].metadata.name).toBe(previousName);
        expect(current[0].spec.http[0].route[0].destination.port.number).toBe(9000);
      } finally {
        spec.network.expose[0] = originalExpose;
        spec.sso[0].authservice.nativeAuthExceptions = originalRules;
        await fixture.update();
        await kubectl(["delete", "service", "replacement", "-n", fixture.ns, "--ignore-not-found"]);
      }
    }, 480000);
    test("recovers from duplicate owned catch-all routes", async () => {
      const listed = JSON.parse(
        await kubectl([
          "get",
          "virtualservices",
          "-n",
          fixture.ns,
          "-l",
          "uds/for=host-auth",
          "-o",
          "json",
        ]),
      );
      const original = listed.items[0];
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
      const current = JSON.parse(
        await kubectl([
          "get",
          "virtualservices",
          "-n",
          fixture.ns,
          "-l",
          "uds/for=host-auth",
          "-o",
          "json",
        ]),
      );
      expect(current.items).toHaveLength(1);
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
      "withdraws the host before retiring guards and unlocking Service deletion",
      async () => {
        spec.network.expose = spec.network.expose.filter(expose => expose.host !== fixture.ns);
        spec.sso = [];
        await fixture.update();
        expect(
          (await get("/basic-auth/native/password", { Authorization: basic })).status,
        ).not.toBe(200);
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
