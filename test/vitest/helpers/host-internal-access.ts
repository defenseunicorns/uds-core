/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { expect, vi } from "vitest";
import { createJwtTestIdentity } from "./host-jwt";
import { Direction } from "../../../src/uds-api/generated/package-v1alpha1";
import { hostAuthenticationFixture, kubectl } from "./host-authentication";

export async function checkInternalAccess(
  fixture: ReturnType<typeof hostAuthenticationFixture>,
  mode: string,
) {
  const { ns, spec } = fixture;
  const peer = ns + "-peer";
  const path = "/anything/internal-only";
  const aliasHost = `httpbin-internal.${ns}.svc.cluster.local`;
  const original = spec.network.allow;
  const host = spec.sso[0].authservice.host as (typeof spec.sso)[0]["authservice"]["host"] & {
    forwardToken?: boolean;
  };
  const originalForward = host.forwardToken;
  let podIP: string;
  // Raw pod-IP HTTP already fails Sidecar mTLS routing without host protection.
  const targets =
    mode === "sidecar" ? (["service", "alias"] as const) : (["service", "alias", "pod"] as const);
  const clients = [
    { namespace: ns, name: "internal-good", access: "allowed" },
    { namespace: ns, name: "internal-other", access: "denied" },
    { namespace: peer, name: "internal-peer", access: "allowed" },
  ];
  const query = async (
    client: (typeof clients)[number],
    token?: string,
    cookie?: string,
    target: (typeof targets)[number] = "service",
    destination = ns,
  ) => {
    const headers = {
      Authorization: fixture.basic,
      ...(token && { "x-uds-authservice-token": token }),
      ...(cookie && { Cookie: cookie }),
    };
    const url =
      target === "alias"
        ? `http://httpbin-internal.${destination}.svc.cluster.local:8081/`
        : target === "pod"
          ? `http://${podIP}:80${path}`
          : `http://httpbin.${destination}.svc.cluster.local:8000${path}`;
    const code = `import urllib.request,urllib.error,json\nr=urllib.request.Request(${JSON.stringify(url)},headers=${JSON.stringify(headers)})
try:
 x=urllib.request.urlopen(r,timeout=3); body=x.read(); h={k.lower():v for k,v in (json.loads(body) if body else {}).get('headers',{}).items()}; print(json.dumps({'status':x.status,'platformToken':'x-uds-authservice-token' in h,'appAuth':h.get('authorization')==${JSON.stringify(fixture.basic)},'cookie':h.get('cookie','')}))
except urllib.error.HTTPError as e: print(json.dumps({'status':e.code,'detail':e.read(160).decode(errors='replace')}))
except (urllib.error.URLError,TimeoutError,ConnectionError): print(json.dumps({'status':0}))`;
    return JSON.parse(
      await fixture.kube(
        ["exec", client.name, "-c", "httpbin", "--", "python3", "-c", code],
        client.namespace,
      ),
    );
  };
  const assertAllowed = async (client: (typeof clients)[number]) => {
    for (const target of targets) {
      const response = await query(client, undefined, undefined, target);
      expect(response.status, `${client.namespace}/${client.name}: ${target} access`).toBe(
        target === "alias" ? 204 : 200,
      );
      if (target !== "alias") expect(response.appAuth).toBe(true);
    }
  };
  const assertDenied = async (client: (typeof clients)[number]) => {
    for (const target of targets) {
      const response = await query(client, undefined, undefined, target);
      const connectionFailure =
        /^upstream connect error or disconnect\/reset before headers\./.test(
          response.detail ?? "",
        ) &&
        /(?:remote connection failure|connection failure|connection timeout)/.test(
          response.detail ?? "",
        );
      // Report only the status and known proxy failure class, never arbitrary response bodies.
      const diagnostic = `${client.namespace}/${client.name}: ${target} HTTP ${response.status}, upstream connection failure=${connectionFailure}`;
      expect([0, 403, 503], diagnostic).toContain(response.status);
      if (response.status === 503) expect(connectionFailure, diagnostic).toBe(true);
    }
  };
  let validated = false;
  try {
    if (mode === "sidecar") {
      // Exercise new connections. NetworkPolicy changes need not close established connections.
      for (const [name, host] of [
        ["httpbin", `httpbin.${ns}.svc.cluster.local`],
        ["httpbin-internal", aliasHost],
      ]) {
        await fixture.apply({
          apiVersion: "networking.istio.io/v1",
          kind: "DestinationRule",
          metadata: { name: `internal-fresh-connections-${name}`, namespace: ns },
          spec: {
            host,
            trafficPolicy: { connectionPool: { http: { maxRequestsPerConnection: 1 } } },
          },
        });
      }
    }
    await fixture.createNamespace(peer, {
      "zarf.dev/agent": "ignore",
      ...(mode === "sidecar"
        ? { "istio-injection": "enabled" }
        : { "istio.io/dataplane-mode": "ambient" }),
    });
    // Pod selectors retain their normal meaning. No extra service-account field is required.
    host.forwardToken = true;
    spec.network.allow = [
      ...original,
      ...[ns, peer].flatMap(remoteNamespace =>
        [80, 8081].map(port => ({
          direction: Direction.Ingress,
          description: `internal-${port}-${remoteNamespace === ns ? "local" : "peer"}`,
          selector: { app: "httpbin" },
          remoteNamespace,
          remoteSelector: { "client-access": "allowed" },
          port,
        })),
      ),
    ];
    await fixture.update();
    const server =
      "from http.server import HTTPServer,BaseHTTPRequestHandler\nclass H(BaseHTTPRequestHandler):\n def do_GET(self): self.send_response(204); self.end_headers()\n def log_message(self,*args): pass\nHTTPServer(('0.0.0.0',8081),H).serve_forever()";
    const startAlias = (namespace: string) =>
      kubectl([
        "exec",
        "deployment/httpbin",
        "-n",
        namespace,
        "-c",
        "httpbin",
        "--",
        "python3",
        "-c",
        `import subprocess,sys; subprocess.Popen([sys.executable,'-c',${JSON.stringify(server)}],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)`,
      ]);
    await startAlias(ns);
    const service = await fixture.read("service/httpbin");
    await fixture.apply({
      apiVersion: "v1",
      kind: "Service",
      metadata: {
        name: "httpbin-internal",
        namespace: ns,
      },
      spec: {
        selector: service.spec.selector,
        ports: [{ name: "http", port: 8081, targetPort: 8081 }],
      },
    });
    const deployment = await fixture.read("deployment/httpbin");
    if (mode === "ambient")
      podIP = (await fixture.read("pods", "app=httpbin")).items[0].status.podIP;
    for (const namespace of [ns, peer]) {
      // Only caller egress is supplied here. Ingress must come from the Package's real rules.
      await fixture.apply({
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: "internal-client-egress", namespace },
        spec: {
          podSelector: { matchLabels: { app: "internal-client" } },
          policyTypes: ["Egress"],
          egress: [{}],
        },
      });
    }
    const createClient = (client: (typeof clients)[number]) =>
      fixture.apply({
        apiVersion: "v1",
        kind: "Pod",
        metadata: {
          name: client.name,
          namespace: client.namespace,
          labels: {
            app: "internal-client",
            "client-access": client.access,
            "zarf.dev/agent": "ignore",
          },
        },
        spec: {
          ...deployment.spec.template.spec,
          serviceAccountName: client.name,
          ...(!process.env.NATIVE_AUTH_TEST_IMAGE && {
            imagePullSecrets: [{ name: "private-registry" }],
          }),
        },
      });
    for (const client of clients) {
      await fixture.apply({
        apiVersion: "v1",
        kind: "ServiceAccount",
        metadata: { name: client.name, namespace: client.namespace },
      });
      await createClient(client);
    }
    await Promise.all(
      clients.map(client =>
        fixture.kube(
          ["wait", "pod/" + client.name, "--for=condition=Ready", "--timeout=120s"],
          client.namespace,
        ),
      ),
    );
    for (const client of [clients[0], clients[2]]) {
      await vi.waitFor(() => assertAllowed(client), { timeout: 30000 });
    }
    await vi.waitFor(() => assertDenied(clients[1]), { timeout: 30000 });
    // Prove this caller can reach the app when its selector matches, then deny it again.
    await fixture.kube(["label", "pod/internal-other", "client-access=allowed", "--overwrite"]);
    await vi.waitFor(() => assertAllowed(clients[1]), { timeout: 30000 });
    await fixture.kube(["label", "pod/internal-other", "client-access=denied", "--overwrite"]);
    if (mode === "ambient") {
      // A new caller pod avoids reusing the previously authorized Ambient connection.
      await fixture.kube(["delete", "pod/internal-other", "--wait=true", "--timeout=120s"]);
      await createClient(clients[1]);
      await fixture.kube(["wait", "pod/internal-other", "--for=condition=Ready", "--timeout=120s"]);
    }
    await vi.waitFor(() => assertDenied(clients[1]), { timeout: 30000 });
    for (const client of [clients[0], clients[2]]) await assertAllowed(client);
    // The internal API was not added to excludedRoutes and still requires browser login externally.
    expect([302, 303]).toContain((await fixture.get(path)).status);
    const pending = (await fixture.get("/")).headers.get("set-cookie")!.split(";")[0];
    const received = await query(clients[0], undefined, pending + "; app-session=keep");
    expect(received.status).toBe(200);
    expect(received.appAuth).toBe(true);
    expect(received.cookie).toContain("app-session=keep");
    expect(received.cookie.includes("authservice-session-id-cookie")).toBe(false);

    const identity = await deployVerifierFixture(fixture, mode, peer);
    const jwt = (changes?: Record<string, unknown>, unsigned = false) =>
      "Bearer " + identity.token(changes, unsigned);
    await startAlias(peer);
    for (const client of [clients[0], clients[2]]) {
      // Keep testing the controller-owned application and both listeners.
      expect((await query(client)).status).toBe(200);
      expect((await query(client, undefined, undefined, "alias")).status).toBe(204);
      for (const target of ["service", "alias"] as const) {
        expect([401, 403]).toContain(
          (await query(client, "unrecognized-format", undefined, target)).status,
        );
      }
      // Wait for both listeners to enforce the private verifier before
      // checking each failure mode against the same key and configuration.
      await vi.waitFor(
        async () => {
          const token = jwt();
          const valid = await query(client, token, undefined, "service", peer);
          expect(valid.status, `${mode} ${client.name}`).toBe(200);
          expect(valid.platformToken).toBe(true);
          expect((await query(client, token, undefined, "alias", peer)).status).toBe(204);
          expect([401, 403]).toContain(
            (await query(client, "unrecognized-format", undefined, "alias", peer)).status,
          );
        },
        { timeout: 30000 },
      );
      for (const token of [jwt({ azp: "another-app" }), jwt() + "corrupt", "unrecognized-format"]) {
        expect([401, 403]).toContain((await query(client, token, undefined, "alias", peer)).status);
      }
      for (const token of [
        jwt({ aud: "another-app" }),
        jwt({ azp: "another-app" }),
        jwt({ iss: "https://another-issuer.invalid" }),
        jwt({ exp: 1 }),
        jwt({ exp: undefined }),
        jwt({}, true),
        jwt() + "corrupt",
        "unrecognized-format",
        jwt() + ", Bearer forged-token",
      ]) {
        expect([401, 403]).toContain(
          (await query(client, token, undefined, "service", peer)).status,
        );
      }
    }
    validated = true;
  } finally {
    try {
      spec.network.allow = original;
      if (originalForward === undefined) delete host.forwardToken;
      else host.forwardToken = originalForward;
      await fixture.update();
      if (validated) {
        // A healthy public native route distinguishes revoked access from a backend outage.
        await vi.waitFor(
          async () =>
            expect(
              (await fixture.get("/basic-auth/native/password", { Authorization: fixture.basic }))
                .status,
            ).toBe(200),
          { timeout: 30000 },
        );
        for (const client of [clients[0], clients[2]]) {
          await vi.waitFor(() => assertDenied(client), { timeout: 30000 });
        }
      }
    } finally {
      // The fixture owns cleanup of the local namespace and its temporary resources.
      await kubectl(["delete", "namespace", peer, "--ignore-not-found", "--wait=false"]);
    }
  }
}

// Reuse the generated policies on an internal-only backend. The peer namespace
// has no Package owner and is deleted by checkInternalAccess even on failure.
async function deployVerifierFixture(
  fixture: ReturnType<typeof hostAuthenticationFixture>,
  mode: string,
  peer: string,
) {
  const owner = `uds/package=${fixture.ns},uds/for=host-auth`;
  const deployment = await fixture.read("deployment/httpbin");
  const [authentication] = (await fixture.read("requestauthentication", owner)).items;
  const [channel] = (await fixture.read("trafficextension", owner)).items;
  expect(authentication.spec.jwtRules).toHaveLength(1);
  expect(channel.spec.lua.inlineCode).toBeTruthy();
  const jwtRule = { ...authentication.spec.jwtRules[0] };
  const identity = createJwtTestIdentity(jwtRule.issuer, fixture.browser);
  delete jwtRule.jwksUri;
  jwtRule.jwks = identity.jwks;
  const imagePullSecrets = process.env.NATIVE_AUTH_TEST_IMAGE
    ? undefined
    : [{ name: "private-registry" }];
  const createAccount = (name: string) =>
    fixture.apply({
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: { name, namespace: peer },
      imagePullSecrets,
    });
  const waypoint = authentication.spec.targetRefs?.[0]?.name;
  const routingLabels: Record<string, string> = {};
  if (mode === "ambient") {
    expect(waypoint).toBeTruthy();
    await createAccount(waypoint);
    const gateway = await fixture.read(`gateways.gateway.networking.k8s.io/${waypoint}`);
    await fixture.apply({
      apiVersion: gateway.apiVersion,
      kind: gateway.kind,
      metadata: { name: waypoint, namespace: peer, labels: { "istio.io/waypoint-for": "all" } },
      spec: gateway.spec,
    });
    await fixture.kube(
      [
        "wait",
        "gateway.gateway.networking.k8s.io/" + waypoint,
        "--for=condition=Programmed",
        "--timeout=120s",
      ],
      peer,
    );
    routingLabels["istio.io/use-waypoint"] = waypoint;
  }
  for (const resource of [channel, authentication]) {
    await fixture.apply({
      apiVersion: resource.apiVersion,
      kind: resource.kind,
      metadata: { name: resource.metadata.name, namespace: peer },
      spec: resource === channel ? channel.spec : { ...authentication.spec, jwtRules: [jwtRule] },
    });
  }
  await createAccount(deployment.spec.template.spec.serviceAccountName);
  await fixture.apply({
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "httpbin", namespace: peer },
    spec: {
      ...deployment.spec,
      template: {
        ...deployment.spec.template,
        metadata: { labels: { ...deployment.spec.template.metadata.labels, ...routingLabels } },
      },
    },
  });
  for (const backend of [
    await fixture.read("service/httpbin"),
    await fixture.read("service/httpbin-internal"),
  ]) {
    await fixture.apply({
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: backend.metadata.name, namespace: peer, labels: routingLabels },
      spec: { selector: backend.spec.selector, ports: backend.spec.ports },
    });
  }
  await fixture.kube(["rollout", "status", "deployment/httpbin", "--timeout=120s"], peer);
  return identity;
}
