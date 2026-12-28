/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { isIPv6 } from "node:net";
import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import { connect as connectHttp2 } from "node:http2";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadAllYaml } from "@kubernetes/client-node";
import { vi } from "vitest";
import type { Allow } from "../../../src/uds-api";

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
export async function wireHostRequest(
  origin: string,
  authority: string,
  options: {
    path?: string;
    method?: string;
    headers?: Record<string, string | string[]>;
    http2?: boolean;
    body?: string;
  } = {},
): Promise<Response> {
  const target = new URL(origin);
  // Cloud setup maps only static hosts. Keep the fixture hostname for TLS and HTTP.
  const gateway = process.env.TENANT_GW_IP || target.hostname;
  const port = Number(process.env.NATIVE_AUTH_GATEWAY_PORT || target.port || 443);
  const path = options.path ?? "/";
  const method = options.method ?? "GET";
  if (options.http2) {
    const host = isIPv6(gateway) ? `[${gateway}]` : gateway;
    const session = connectHttp2(`https://${host}:${port}`, {
      servername: target.hostname,
    });
    const request = session.request({
      ":authority": authority,
      ":method": method,
      ":path": path,
      ...options.headers,
    });
    session.on("error", error => request.destroy(error));
    session.setTimeout(10000, () => session.destroy(new Error("HTTP/2 test request timed out")));
    try {
      const response = once(request, "response");
      request.end(options.body);
      const [values] = await response;
      const headers = new Headers();
      for (const [name, value] of Object.entries(values)) {
        if (name.startsWith(":")) continue;
        for (const field of Array.isArray(value) ? value : [value])
          if (field !== undefined) headers.append(name, String(field));
      }
      const body = await buffer(request);
      const status = Number(values[":status"]);
      return new Response([204, 205, 304].includes(status) ? null : body, { status, headers });
    } finally {
      session.close();
    }
  }
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: gateway,
        servername: target.hostname,
        port,
        path,
        method,
        headers: [
          "Host",
          authority,
          ...Object.entries(options.headers ?? {}).flatMap(([name, values]) =>
            (Array.isArray(values) ? values : [values]).flatMap(value => [name, value]),
          ),
        ],
        signal: AbortSignal.timeout(10000),
      },
      resolve,
    );
    request.on("error", reject);
    request.end(options.body);
  });
  const headers = new Headers();
  for (let i = 0; i < response.rawHeaders.length; i += 2)
    headers.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
  const body = await buffer(response);
  const status = response.statusCode!;
  return new Response([204, 205, 304].includes(status) ? null : body, { status, headers });
}

export function hostRequest(
  url: string,
  init: { method?: string; headers?: HeadersInit; body?: string } = {},
): Promise<Response> {
  const target = new URL(url);
  return wireHostRequest(target.origin, target.host, {
    path: target.pathname + target.search,
    method: init.method,
    headers: Object.fromEntries(new Headers(init.headers)),
    body: init.body,
  });
}

export function hostAuthenticationFixture(mode: string) {
  const ns = `native-auth-${mode}-${randomUUID().slice(0, 8)}`;
  const origin = `https://${ns}.uds.dev`;
  const browser = ns + "-browser";
  const basic = "Basic " + Buffer.from("native:password").toString("base64");
  const spec = {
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
  const kube = (args: string[], namespace = ns) => kubectl(["-n", namespace, ...args]);
  const apply = (value: unknown) => kubectl(["apply", "-f", "-"], JSON.stringify(value));
  const patch = (kind: string, name: string, operations: unknown[]) =>
    kube(["patch", kind, name, "--type=json", "-p", JSON.stringify(operations)]);
  const read = async (resource: string, selector?: string, namespace = ns) =>
    JSON.parse(
      await kube(["get", resource, ...(selector ? ["-l", selector] : []), "-o", "json"], namespace),
    );
  const readPackage = () => read(`package/${ns}`);
  const waitForReconciliation = async () =>
    vi.waitFor(
      async () => {
        const pkg = await readPackage();
        if (
          pkg.status?.phase !== "Ready" ||
          pkg.status.observedGeneration !== pkg.metadata.generation
        )
          throw new Error(`Waiting for ${ns}: ${pkg.status?.phase}`);
        return pkg;
      },
      { timeout: 240000, interval: 500 },
    );
  const update = async (nextSpec = spec, dryRun = false) => {
    await kube([
      "patch",
      `package/${ns}`,
      "--type=merge",
      ...(dryRun ? ["--dry-run=server"] : []),
      "-p",
      JSON.stringify({ spec: nextSpec }),
    ]);
    if (!dryRun) return waitForReconciliation();
  };
  const createNamespace = async (name: string, labels: Record<string, string> = {}) => {
    await apply({ apiVersion: "v1", kind: "Namespace", metadata: { name, labels } });
    if (!process.env.NATIVE_AUTH_TEST_IMAGE) {
      const secret = JSON.parse(
        await kubectl(["get", "secret", "private-registry", "-n", "zarf", "-o", "json"]),
      );
      await apply({
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: "private-registry", namespace: name },
        data: secret.data,
        type: secret.type,
      });
    }
  };
  async function deploy(packageSpec = spec) {
    await createNamespace(ns);
    const services = packageSpec.network.expose.map(({ service }) => service);
    const docs = loadAllYaml(
      readFileSync(
        resolve(__dirname, "../../../src/test/app-ambient-authservice-tenant.yaml"),
        "utf8",
      ).replaceAll("authservice-ambient-test-app", ns),
    ).filter(doc => services.includes(doc.metadata?.name));
    // Match GitLab's narrower Service selector while retaining broader Package grants.
    const protectedService = docs.find(
      doc => doc.kind === "Service" && doc.metadata.name === "httpbin",
    );
    protectedService.spec.selector.version = "v1";
    protectedService.spec.ports[0].targetPort = "http";
    await apply({
      apiVersion: "v1",
      kind: "List",
      items: docs.filter(d => d.kind !== "Deployment"),
    });
    await apply({
      apiVersion: "uds.dev/v1alpha1",
      kind: "Package",
      metadata: { name: ns, namespace: ns },
      spec: packageSpec,
    });
    // Wait for mesh enrollment so new app pods use the configured mesh mode.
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
      // Check application health independently of host authentication.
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
    for (const name of services)
      await kube(["rollout", "status", "deploy/" + name, "--timeout=180s"]);
    await waitForReconciliation();
  }
  const cleanup = () =>
    kubectl(["delete", "namespace", ns, "--ignore-not-found", "--wait=true", "--timeout=240s"]);
  const get = (path: string, headers: HeadersInit = {}) => hostRequest(origin + path, { headers });
  return {
    ns,
    kube,
    createNamespace,
    origin,
    browser,
    basic,
    spec,
    apply,
    patch,
    deploy,
    cleanup,
    get,
    update,
    read,
    readPackage,
  };
}
