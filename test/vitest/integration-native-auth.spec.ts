/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { hostAuthenticationFixture, hostRequest, kubectl } from "./helpers/host-authentication";

for (const mode of ["ambient", "sidecar"]) {
  describe.sequential(`native application authentication (${mode})`, () => {
    const fixture = hostAuthenticationFixture(mode);
    const { origin, basic, get, spec } = fixture;
    beforeAll(() => fixture.deploy(), 480000);
    afterAll(() => fixture.cleanup(), 245000);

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
      expect((await get("/basic-auth/native/password", { Authorization: basic })).status).toBe(200);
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
