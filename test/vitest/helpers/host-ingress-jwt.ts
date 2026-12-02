/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, vi } from "vitest";
import { kubectl, wireHostRequest } from "./host-authentication";

/** Exercise the deployed post-Authservice verifier with disposable signing keys.
 * The temporary filter stubs Authservice only for this fixture's private test path.
 * It returns after the ingress verifier, so a downstream denial cannot hide an ingress bypass.
 */
export async function checkIngressJwt(ns: string, origin: string, clientId: string) {
  const namespace = "istio-tenant-gateway";
  const filters = JSON.parse(
    await kubectl([
      "get",
      "envoyfilters",
      "-n",
      namespace,
      "-l",
      `uds/package=${ns},uds/for=host-auth`,
      "-o",
      "json",
    ]),
  ).items;
  const managed = filters.find(
    (f: { spec: { configPatches: { patch: { value: { name: string } } }[] } }) =>
      f.spec.configPatches.some(p => p.patch.value.name?.startsWith("uds.host-jwt.")),
  );
  expect(managed, "generated ingress JWT filter").toBeDefined();
  const original = managed.spec.configPatches.find((p: { patch: { value: { name: string } } }) =>
    p.patch.value.name?.startsWith("uds.host-jwt."),
  ).patch.value;
  const verifier = structuredClone(original);
  const route = original.name.slice("uds.host-jwt.".length);
  const provider = verifier.typed_config.providers.browser;
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = randomUUID();
  provider.local_jwks = {
    inline_string: JSON.stringify({
      keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
    }),
  };
  delete provider.remote_jwks;
  const host = new URL(origin).hostname;
  const path = "/anything/ingress-jwt-test";
  const match = (name: string) => ({
    context: "GATEWAY",
    listener: {
      filterChain: {
        filter: {
          name: "envoy.filters.network.http_connection_manager",
          subFilter: { name },
        },
      },
    },
  });
  const name = `jwt-test-${ns}`;
  const resource = {
    apiVersion: "networking.istio.io/v1alpha3",
    kind: "EnvoyFilter",
    metadata: { name, namespace },
    spec: {
      priority: 100,
      workloadSelector: { labels: { app: "tenant-ingressgateway" } },
      configPatches: [
        {
          applyTo: "HTTP_FILTER",
          match: match(original.name),
          patch: { operation: "REPLACE", value: verifier },
        },
        {
          applyTo: "HTTP_FILTER",
          match: match("envoy.filters.http.rbac"),
          patch: {
            operation: "INSERT_BEFORE",
            value: {
              name: "jwt-test-authservice",
              typed_config: {
                "@type": "type.googleapis.com/envoy.extensions.filters.http.lua.v3.Lua",
                inlineCode: `function envoy_on_request(handle)
  local headers = handle:headers()
  if headers:get(":authority") ~= ${JSON.stringify(host)} or headers:get(":path") ~= ${JSON.stringify(path)} then return end
  handle:streamInfo():dynamicMetadata():set("envoy.filters.http.lua", ${JSON.stringify("uds_native_" + route)}, "native")
  local token = headers:get("x-test-authservice-output")
  if token then headers:replace("x-uds-authservice-token", token) end
end`,
              },
            },
          },
        },
        {
          applyTo: "HTTP_FILTER",
          match: match("uds.host-jwt-proof." + route),
          patch: {
            operation: "INSERT_AFTER",
            value: {
              name: "jwt-test-result",
              typed_config: {
                "@type": "type.googleapis.com/envoy.extensions.filters.http.lua.v3.Lua",
                inlineCode: `function envoy_on_request(handle)
  if handle:headers():get(":authority") == ${JSON.stringify(host)} and handle:headers():get(":path") == ${JSON.stringify(path)} then
    handle:respond({[":status"] = "204"}, "")
  end
end`,
              },
            },
          },
        },
      ],
    },
  };
  const claims = {
    iss: provider.issuer,
    aud: clientId,
    azp: clientId,
    exp: Math.floor(Date.now() / 1000) + 300,
  };
  const jwt = (changes: Record<string, unknown> = {}, unsigned = false) => {
    const header = Buffer.from(JSON.stringify({ alg: unsigned ? "none" : "RS256", kid })).toString(
      "base64url",
    );
    const payload = Buffer.from(JSON.stringify({ ...claims, ...changes })).toString("base64url");
    const input = header + "." + payload;
    return (
      input +
      "." +
      (unsigned ? "" : sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url"))
    );
  };
  const request = async (token?: string, http2 = false) =>
    (
      await wireHostRequest(origin, host, {
        path,
        http2,
        headers: token ? { "x-test-authservice-output": "Bearer " + token } : {},
      })
    ).status;
  try {
    await kubectl(["apply", "-f", "-"], JSON.stringify(resource));
    await vi.waitFor(async () => expect(await request(jwt())).toBe(204), {
      timeout: 30000,
      interval: 500,
    });
    for (const http2 of [false, true]) {
      expect(await request(jwt(), http2)).toBe(204);
      expect(await request(undefined, http2)).toBe(403);
      expect(await request(jwt({ azp: "another-app" }), http2)).toBe(403);
      for (const token of [
        jwt({ aud: "another-app" }),
        jwt({ iss: "https://another-issuer.invalid" }),
        jwt({ exp: 1 }),
        jwt({ exp: undefined }),
        jwt({}, true),
        jwt() + "corrupt",
      ])
        expect([401, 403]).toContain(await request(token, http2));
    }
  } finally {
    await kubectl(["delete", "envoyfilter", name, "-n", namespace, "--ignore-not-found"]);
  }
}
