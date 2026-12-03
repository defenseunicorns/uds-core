/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { request as httpsRequest } from "node:https";
import { constants as http2, connect as connectHttp2 } from "node:http2";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadAllYaml } from "@kubernetes/client-node";
import { vi } from "vitest";
import type { Allow } from "../../../src/pepr/operator/crd";

export const kubectl = (args: string[], input?: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = execFile(
      "kubectl",
      args,
      { encoding: "utf8", timeout: 300000 },
      (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(stdout)),
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });

/** Send the exact authority on the wire, including an explicit default port. */
export function wireHostRequest(
  origin: string,
  authority: string,
  options: {
    path?: string;
    method?: string;
    headers?: Record<string, string | string[]>;
    http2?: boolean;
  } = {},
): Promise<Response> {
  const target = new URL(origin);
  const port = Number(process.env.NATIVE_AUTH_GATEWAY_PORT || target.port || 443);
  const path = options.path ?? "/";
  const method = options.method ?? "GET";
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    if (options.http2) {
      const session = connectHttp2(`https://${target.hostname}:${port}`, {
        servername: target.hostname,
      });
      session.on("error", reject);
      session.setTimeout(10000, () => session.destroy(new Error("HTTP/2 test request timed out")));
      const request = session.request({
        ":authority": authority,
        ":method": method,
        ":path": path,
        ...options.headers,
      });
      let status = 0;
      const headers = new Headers();
      request.on("response", values => {
        status = Number(values[":status"]);
        for (const [name, value] of Object.entries(values)) {
          if (name.startsWith(":")) continue;
          for (const field of Array.isArray(value) ? value : [value])
            if (field !== undefined) headers.append(name, String(field));
        }
      });
      request.on("data", data => chunks.push(Buffer.from(data)));
      request.on("error", error => {
        session.destroy();
        reject(error);
      });
      request.on("end", () => {
        session.close();
        resolve(
          new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), {
            status,
            headers,
          }),
        );
      });
      request.end();
    } else {
      const headers = [
        "Host",
        authority,
        ...Object.entries(options.headers ?? {}).flatMap(([name, values]) =>
          (Array.isArray(values) ? values : [values]).flatMap(value => [name, value]),
        ),
      ];
      const request = httpsRequest(
        {
          hostname: target.hostname,
          servername: target.hostname,
          port,
          path,
          method,
          headers,
          signal: AbortSignal.timeout(10000),
        },
        response => {
          response.on("data", data => chunks.push(Buffer.from(data)));
          response.on("error", reject);
          response.on("end", () => {
            const result = new Headers();
            for (let i = 0; i < response.rawHeaders.length; i += 2)
              result.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
            const status = response.statusCode!;
            resolve(
              new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), {
                status,
                headers: result,
              }),
            );
          });
        },
      );
      request.on("error", reject);
      request.end();
    }
  });
}

export async function hostRequest(url: string, init: RequestInit = {}): Promise<Response> {
  // Preserve the public URL authority when a second local cluster uses another
  // TCP port. Fetch derives HTTP/2 :authority from its URL even with a Host header.
  if (process.env.NATIVE_AUTH_GATEWAY_PORT) {
    const target = new URL(url);
    if (target.hostname.endsWith(".uds.dev")) {
      if (init.body != null && typeof init.body !== "string")
        throw new Error("The local gateway transport supports string request bodies only");
      return new Promise<Response>((resolve, reject) => {
        const req = httpsRequest(
          target,
          {
            port: Number(process.env.NATIVE_AUTH_GATEWAY_PORT),
            method: init.method ?? "GET",
            headers: { ...Object.fromEntries(new Headers(init.headers)), Host: target.host },
            signal: init.signal ?? AbortSignal.timeout(10000),
          },
          res => {
            const chunks: Buffer[] = [];
            res.on("data", chunk => chunks.push(Buffer.from(chunk)));
            res.on("error", reject);
            res.on("end", () => {
              const headers = new Headers();
              for (let index = 0; index < res.rawHeaders.length; index += 2)
                headers.append(res.rawHeaders[index], res.rawHeaders[index + 1]);
              const status = res.statusCode!;
              resolve(
                new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), {
                  status,
                  headers,
                }),
              );
            });
          },
        );
        req.on("error", reject);
        req.end(init.body);
      });
    }
  }
  const send = () =>
    fetch(url, { ...init, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(10000) });
  try {
    return await send();
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (
      !(cause instanceof Error) ||
      !("code" in cause) ||
      cause.code !== "ERR_HTTP2_STREAM_ERROR" ||
      !("http2ErrorCode" in cause) ||
      cause.http2ErrorCode !== http2.NGHTTP2_REFUSED_STREAM
    )
      throw error;
    return send(); // REFUSED_STREAM means the request was not processed (RFC 9113, section 8.7).
  }
}

export function hostAuthenticationFixture(mode: string) {
  const ns = `native-auth-${mode}-${randomUUID().slice(0, 8)}`;
  const origin = `https://${ns}.uds.dev`;
  const browser = ns + "-browser";
  const basic = "Basic " + Buffer.from("native:password").toString("base64");
  const metricsPath = "/base64/" + Buffer.from("native_auth_scrape 1\n").toString("base64");
  const spec = {
    monitor: [
      { selector: { app: "httpbin" }, portName: "http", targetPort: 80, path: metricsPath },
    ],
    network: {
      allow: [] as Allow[],
      serviceMesh: { mode },
      expose: [
        {
          host: ns,
          service: "httpbin",
          port: 8000,
          targetPort: 80,
          selector: { app: "httpbin" },
          description: "native auth fixture",
        },
        {
          host: ns + "-public",
          service: "httpbin2",
          port: 8000,
          targetPort: 80,
          selector: { app: "httpbin2" },
        },
      ],
    },
    sso: [
      {
        name: "Browser",
        clientId: browser,
        authservice: {
          host: {
            exposeHost: ns,
            excludedRoutes: [
              { name: "basic", methods: ["GET"], path: { prefix: "/basic-auth/" } },
              { name: "bearer", methods: ["GET"], path: { exact: "/bearer" } },
              // Body echo is only a logging/privacy test fixture.
              { name: "body-echo", methods: ["POST"], path: { prefix: "/anything/" } },
              // Header echo is deliberately public in this test fixture, not an application recipe.
              { name: "echo", methods: ["GET"], path: { exact: "/headers" } },
            ],
          },
        },
        redirectUris: [origin + "/authservice/callback"],
      },
    ],
  };
  const apply = (value: unknown) => kubectl(["apply", "-f", "-"], JSON.stringify(value));
  const readPackage = async () =>
    JSON.parse(await kubectl(["get", "package", ns, "-n", ns, "-o", "json"]));
  const waitForReconciliation = async () =>
    vi.waitFor(
      async () => {
        const pkg = await readPackage();
        if (
          pkg.status?.phase !== "Ready" ||
          pkg.status.observedGeneration !== pkg.metadata.generation
        )
          throw new Error(`Waiting for ${ns}: ${pkg.status?.phase}`);
      },
      { timeout: 240000, interval: 500 },
    );
  const update = async () => {
    await kubectl([
      "patch",
      "package",
      ns,
      "-n",
      ns,
      "--type=merge",
      "-p",
      JSON.stringify({ spec }),
    ]);
    await waitForReconciliation();
  };
  async function deploy() {
    await kubectl(["create", "namespace", ns]);
    if (!process.env.NATIVE_AUTH_TEST_IMAGE) {
      const secret = JSON.parse(
        await kubectl(["get", "secret", "private-registry", "-n", "zarf", "-o", "json"]),
      );
      await apply({
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: "private-registry", namespace: ns },
        data: secret.data,
        type: secret.type,
      });
    }
    const docs = loadAllYaml(
      readFileSync(
        resolve(__dirname, "../../../src/test/app-ambient-authservice-tenant.yaml"),
        "utf8",
      ).replaceAll("authservice-ambient-test-app", ns),
    ).filter(doc => ["httpbin", "httpbin2"].includes(doc.metadata?.name));
    // Match GitLab's narrower Service selector while retaining broader Package grants.
    const protectedService = docs.find(
      doc => doc.kind === "Service" && doc.metadata.name === "httpbin",
    );
    protectedService.spec.selector.version = "v1";
    await apply({
      apiVersion: "v1",
      kind: "List",
      items: docs.filter(d => d.kind !== "Deployment"),
    });
    await apply({
      apiVersion: "uds.dev/v1alpha1",
      kind: "Package",
      metadata: { name: ns, namespace: ns },
      spec,
    });
    // Ready now requires active workload guards. Wait for enrollment before creating the app.
    await vi.waitFor(
      async () => {
        const labels = JSON.parse(await kubectl(["get", "namespace", ns, "-o", "json"])).metadata
          .labels;
        if (
          mode === "sidecar"
            ? labels["istio-injection"] !== "enabled"
            : labels["istio.io/dataplane-mode"] !== "ambient"
        )
          throw new Error("Waiting for mesh enrollment");
      },
      { timeout: 120000, interval: 500 },
    );
    for (const doc of docs.filter(d => d.kind === "Deployment")) {
      const app = doc.spec.template.spec.containers[0];
      app.ports[0].name = "http";
      // The enforcement probe is answered by Envoy; the app needs its own readiness check.
      app.readinessProbe = {
        httpGet: { path: "/status/200", port: 80 },
        periodSeconds: 1,
        failureThreshold: 60,
      };
      if (process.env.NATIVE_AUTH_TEST_IMAGE) {
        doc.spec.template.spec.containers[0].image = process.env.NATIVE_AUTH_TEST_IMAGE;
        doc.spec.template.metadata.labels["zarf.dev/agent"] = "ignore";
      }
      await apply(doc);
    }
    for (const name of ["httpbin", "httpbin2"])
      await kubectl(["rollout", "status", "deploy/" + name, "-n", ns, "--timeout=180s"]);
    await waitForReconciliation();
  }
  const cleanup = () =>
    process.env.NATIVE_AUTH_KEEP_FIXTURES === "true"
      ? Promise.resolve("")
      : kubectl(["delete", "namespace", ns, "--ignore-not-found", "--wait=true", "--timeout=240s"]);
  const get = (path: string, headers: HeadersInit = {}) => hostRequest(origin + path, { headers });
  return {
    ns,
    origin,
    browser,
    basic,
    metricsPath,
    spec,
    apply,
    deploy,
    cleanup,
    get,
    update,
    readPackage,
    waitForReconciliation,
  };
}
