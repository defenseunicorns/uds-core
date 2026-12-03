/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, vi } from "vitest";
import { Direction } from "../../../src/pepr/operator/crd/generated/package-v1alpha1";
import { hostAuthenticationFixture, kubectl } from "./host-authentication";

export async function checkInternalAccess(
  fixture: ReturnType<typeof hostAuthenticationFixture>,
  mode: string,
) {
  const { ns, spec } = fixture;
  const peer = ns + "-peer";
  const path = "/anything/internal-only";
  const original = spec.network.allow;
  const authservice = spec.sso[0].authservice as (typeof spec.sso)[0]["authservice"] & {
    forwardToken?: boolean;
  };
  const originalForward = authservice.forwardToken;
  const clients = [
    { namespace: ns, name: "internal-good", access: "allowed" },
    { namespace: ns, name: "internal-other", access: "denied" },
    { namespace: peer, name: "internal-peer", access: "allowed" },
  ];
  const query = async (
    client: (typeof clients)[number],
    token?: string,
    cookie?: string,
    secondary = false,
  ) => {
    const headers = {
      Authorization: fixture.basic,
      ...(token && { "x-uds-authservice-token": token }),
      ...(cookie && { Cookie: cookie }),
    };
    const url = secondary
      ? `http://httpbin-internal.${ns}.svc.cluster.local:8081/`
      : `http://httpbin.${ns}.svc.cluster.local:8000${path}`;
    const code = `import urllib.request,urllib.error,json\nr=urllib.request.Request(${JSON.stringify(url)},headers=${JSON.stringify(headers)})
try:
 x=urllib.request.urlopen(r,timeout=3); body=x.read(); h={k.lower():v for k,v in (json.loads(body) if body else {}).get('headers',{}).items()}; print(json.dumps({'status':x.status,'platformToken':'x-uds-authservice-token' in h,'appAuth':h.get('authorization')==${JSON.stringify(fixture.basic)},'cookie':h.get('cookie','')}))
except urllib.error.HTTPError as e: print(json.dumps({'status':e.code,'detail':e.read(160).decode(errors='replace')}))
except (urllib.error.URLError,TimeoutError,ConnectionError): print(json.dumps({'status':0}))`;
    return JSON.parse(
      await kubectl([
        "exec",
        client.name,
        "-n",
        client.namespace,
        "-c",
        "httpbin",
        "--",
        "python3",
        "-c",
        code,
      ]),
    );
  };
  const assertAllowed = async (client: (typeof clients)[number]) => {
    const response = await query(client);
    expect(response.status, `${client.namespace}/${client.name}: internal access`).toBe(200);
    expect(response.appAuth).toBe(true);
  };
  const assertDenied = async (client: (typeof clients)[number]) => {
    const response = await query(client);
    const connectionFailure =
      /^upstream connect error or disconnect\/reset before headers\./.test(response.detail ?? "") &&
      /(?:remote connection failure|connection failure|connection timeout)/.test(
        response.detail ?? "",
      );
    // Report only the status and known proxy failure class, never arbitrary response bodies.
    const diagnostic = `${client.namespace}/${client.name}: HTTP ${response.status}, upstream connection failure=${connectionFailure}`;
    expect([0, 403, 503], diagnostic).toContain(response.status);
    if (response.status === 503) expect(connectionFailure, diagnostic).toBe(true);
  };
  let validated = false;
  let authentication:
    | {
        metadata: { name: string };
        spec: { jwtRules: { issuer: string; jwksUri?: string; jwks?: string }[] };
      }
    | undefined;
  try {
    if (mode === "sidecar") {
      // Exercise new connections. NetworkPolicy changes need not close established connections.
      await fixture.apply({
        apiVersion: "networking.istio.io/v1",
        kind: "DestinationRule",
        metadata: { name: "internal-fresh-connections", namespace: ns },
        spec: {
          host: `httpbin.${ns}.svc.cluster.local`,
          trafficPolicy: { connectionPool: { http: { maxRequestsPerConnection: 1 } } },
        },
      });
    }
    await fixture.apply({
      apiVersion: "v1",
      kind: "Namespace",
      metadata: {
        name: peer,
        labels: {
          "zarf.dev/agent": "ignore",
          ...(mode === "sidecar"
            ? { "istio-injection": "enabled" }
            : { "istio.io/dataplane-mode": "ambient" }),
        },
      },
    });
    if (!process.env.NATIVE_AUTH_TEST_IMAGE) {
      const secret = JSON.parse(
        await kubectl(["get", "secret", "private-registry", "-n", "zarf", "-o", "json"]),
      );
      await fixture.apply({
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: "private-registry", namespace: peer },
        data: secret.data,
        type: secret.type,
      });
    }
    // Pod selectors retain their normal meaning. No extra service-account field is required.
    authservice.forwardToken = true;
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
    await kubectl([
      "exec",
      "deployment/httpbin",
      "-n",
      ns,
      "-c",
      "httpbin",
      "--",
      "python3",
      "-c",
      `import subprocess,sys; subprocess.Popen([sys.executable,'-c',${JSON.stringify(server)}],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)`,
    ]);
    await fixture.apply({
      apiVersion: "v1",
      kind: "Service",
      metadata: {
        name: "httpbin-internal",
        namespace: ns,
        ...(mode === "ambient" && {
          labels: { "istio.io/use-waypoint": fixture.browser + "-waypoint" },
        }),
      },
      spec: {
        selector: { app: "httpbin" },
        ports: [{ name: "http", port: 8081, targetPort: 8081 }],
      },
    });
    const deployment = JSON.parse(
      await kubectl(["get", "deployment", "httpbin", "-n", ns, "-o", "json"]),
    );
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
        kubectl([
          "wait",
          "pod/" + client.name,
          "-n",
          client.namespace,
          "--for=condition=Ready",
          "--timeout=120s",
        ]),
      ),
    );
    for (const client of [clients[0], clients[2]]) {
      await vi.waitFor(() => assertAllowed(client), { timeout: 30000 });
    }
    await vi.waitFor(() => assertDenied(clients[1]), { timeout: 30000 });
    // Prove this caller can reach the app when its selector matches, then deny it again.
    await kubectl([
      "label",
      "pod/internal-other",
      "-n",
      ns,
      "client-access=allowed",
      "--overwrite",
    ]);
    await vi.waitFor(() => assertAllowed(clients[1]), { timeout: 30000 });
    await kubectl(["label", "pod/internal-other", "-n", ns, "client-access=denied", "--overwrite"]);
    if (mode === "ambient") {
      // A new caller pod avoids reusing the previously authorized Ambient connection.
      await kubectl(["delete", "pod/internal-other", "-n", ns, "--wait=true", "--timeout=120s"]);
      await createClient(clients[1]);
      await kubectl([
        "wait",
        "pod/internal-other",
        "-n",
        ns,
        "--for=condition=Ready",
        "--timeout=120s",
      ]);
    }
    await vi.waitFor(() => assertDenied(clients[1]), { timeout: 30000 });
    for (const client of [clients[0], clients[2]]) await assertAllowed(client);
    // The internal API was not added to nativeAuthExceptions and still requires browser login externally.
    expect([302, 303]).toContain((await fixture.get(path)).status);
    const pending = (await fixture.get("/")).headers.get("set-cookie")!.split(";")[0];
    const received = await query(clients[0], undefined, pending + "; app-session=keep");
    expect(received.status).toBe(200);
    expect(received.appAuth).toBe(true);
    expect(received.cookie).toContain("app-session=keep");
    expect(received.cookie.includes("authservice-session-id-cookie")).toBe(false);

    // Use a temporary key only on this fixture's RequestAuthentication to isolate JWT checks.
    // Real Keycloak keys and browser sessions are exercised by the browser tests.
    authentication = JSON.parse(
      await kubectl([
        "get",
        "requestauthentication",
        "-n",
        ns,
        "-l",
        `uds/package=${ns},uds/for=host-auth`,
        "-o",
        "json",
      ]),
    ).items[0];
    expect(authentication).toBeDefined();
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const kid = randomUUID();
    const jwtRule = { ...authentication!.spec.jwtRules[0] };
    delete jwtRule.jwksUri;
    jwtRule.jwks = JSON.stringify({
      keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
    });
    await kubectl([
      "patch",
      "requestauthentication",
      authentication!.metadata.name,
      "-n",
      ns,
      "--type=json",
      "-p",
      JSON.stringify([{ op: "replace", path: "/spec/jwtRules", value: [jwtRule] }]),
    ]);
    const jwt = (changes: Record<string, unknown> = {}, unsigned = false) => {
      const header = Buffer.from(
        JSON.stringify({ alg: unsigned ? "none" : "RS256", kid }),
      ).toString("base64url");
      const payload = Buffer.from(
        JSON.stringify({
          iss: jwtRule.issuer,
          aud: fixture.browser,
          azp: fixture.browser,
          exp: Math.floor(Date.now() / 1000) + 300,
          ...changes,
        }),
      ).toString("base64url");
      const input = header + "." + payload;
      return (
        "Bearer " +
        input +
        "." +
        (unsigned ? "" : sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url"))
      );
    };
    for (const client of [clients[0], clients[2]]) {
      expect((await query(client)).status).toBe(200);
      // Wait for each caller to observe the test key before checking invalid tokens.
      await vi.waitFor(
        async () => {
          const valid = await query(client, jwt());
          expect(valid.status, `${mode} ${client.name}: ${valid.detail ?? ""}`).toBe(200);
          expect(valid.platformToken).toBe(true);
        },
        { timeout: 30000 },
      );
      expect((await query(client, undefined, undefined, true)).status).toBe(204);
      expect((await query(client, jwt(), undefined, true)).status).toBe(204);
      for (const token of [jwt({ azp: "another-app" }), jwt() + "corrupt", "unrecognized-format"]) {
        expect([401, 403]).toContain((await query(client, token, undefined, true)).status);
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
        expect([401, 403]).toContain((await query(client, token)).status);
      }
    }
    validated = true;
  } finally {
    try {
      if (authentication) {
        await kubectl([
          "patch",
          "requestauthentication",
          authentication.metadata.name,
          "-n",
          ns,
          "--type=json",
          "-p",
          JSON.stringify([{ op: "replace", path: "/spec", value: authentication.spec }]),
        ]);
      }
      spec.network.allow = original;
      if (originalForward === undefined) delete authservice.forwardToken;
      else authservice.forwardToken = originalForward;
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
      if (mode === "sidecar") {
        await kubectl([
          "delete",
          "destinationrule",
          "internal-fresh-connections",
          "-n",
          ns,
          "--ignore-not-found",
        ]);
      }
      await kubectl([
        "delete",
        "networkpolicy",
        "internal-client-egress",
        "-n",
        ns,
        "--ignore-not-found",
      ]);
      for (const client of clients.filter(c => c.namespace === ns))
        await kubectl([
          "delete",
          "pod",
          client.name,
          "-n",
          ns,
          "--ignore-not-found",
          "--wait=false",
        ]);
      await kubectl(["delete", "namespace", peer, "--ignore-not-found", "--wait=false"]);
    }
  }
}
