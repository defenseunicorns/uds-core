/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { Phase, Protocol, UDSPackage } from "../../../crd";
import { KeycloakClientMode } from "../../config/types";

const mockFetch = vi.fn();
const mockK8sGet = vi.fn();
const mockK8sApply = vi.fn();

vi.mock("../../../reconcilers", () => ({ updateStatus: vi.fn() }));

vi.mock("pepr", () => ({
  K8s: () => ({
    Apply: mockK8sApply,
    InNamespace: () => ({
      Get: mockK8sGet,
    }),
  }),
  kind: { Secret: "Secret" },
  fetch: (...args: unknown[]) => mockFetch(...args),
  Log: {
    child: vi.fn().mockReturnValue({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  },
}));

vi.mock("fs", () => ({
  default: {
    promises: {
      readFile: vi.fn().mockResolvedValue("mock-sa-token"),
    },
  },
}));

import fs from "fs";
import { UDSConfig } from "../../config/config";
import { keycloak } from "../client-sync";
import {
  credentialsCreate,
  credentialsCreateOrUpdate,
  credentialsDelete,
  credentialsGet,
  credentialsGetAccessToken,
  credentialsUpdate,
  getClientSecretToken,
  getSignedJwtToken,
  isCachedTokenValid,
  parseKeycloakToken,
  readServiceAccountToken,
  resetCachedToken,
} from "./client-credentials";

function makeJwt(exp: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64");
  const payload = Buffer.from(
    JSON.stringify({ exp, resource_access: { "realm-management": { roles: [] } } }),
  ).toString("base64");
  return `${header}.${payload}.signature`;
}

function okTokenResponse(token: string) {
  return { ok: true, status: 200, statusText: "OK", data: { access_token: token } };
}

function errorResponse(status: number, statusText: string) {
  return { ok: false, status, statusText, data: { error: statusText } };
}

describe("existing Mattermost client with a legacy subject mapper", () => {
  const mapper = {
    name: "mattermostid-sub",
    protocol: Protocol.OpenidConnect,
    protocolMapper: "oidc-usermodel-attribute-mapper",
    consentRequired: false,
    config: {
      "introspection.token.claim": "true",
      "userinfo.token.claim": "true",
      "user.attribute": "mattermostid",
      "id.token.claim": "true",
      "lightweight.claim": "true",
      "access.token.claim": "true",
      "claim.name": "sub",
      "jsonType.label": "String",
    },
  };
  const sso = {
    name: "Mattermost Login",
    clientId: "uds-swf-mattermost-openid",
    defaultClientScopes: ["openid", "profile", "email"],
    redirectUris: ["https://chat.uds.dev/*"],
    enabled: true,
    alwaysDisplayInConsole: false,
    standardFlowEnabled: true,
    serviceAccountsEnabled: false,
    publicClient: false,
    protocolMappers: [mapper],
  };
  const client = {
    ...sso,
    attributes: { "uds.core.groups": "", "logout.confirmation.enabled": "true" },
  };
  const existing = {
    id: "legacy-client-uuid",
    name: "Mattermost Login",
    clientId: "uds-swf-mattermost-openid",
    protocol: "openid-connect",
    enabled: true,
    alwaysDisplayInConsole: false,
    standardFlowEnabled: true,
    serviceAccountsEnabled: false,
    publicClient: false,
    secret: "existing-client-secret",
    defaultClientScopes: ["email", "openid", "profile"],
    redirectUris: ["https://chat.uds.dev/*"],
    attributes: { "created-by": "uds-operator", "logout.confirmation.enabled": "true" },
    protocolMappers: [
      {
        id: "mapper-uuid",
        name: "mattermostid-sub",
        protocol: "openid-connect",
        protocolMapper: "oidc-usermodel-attribute-mapper",
        config: { ...mapper.config },
      },
    ],
  };
  const mattermostSso = {
    ...sso,
    secretConfig: {
      name: "mattermost-sso",
      template: { MM_OPENIDSETTINGS_SECRET: "clientField(secret)" },
    },
  };
  const ok = { ok: true, status: 200, statusText: "OK" };

  function mattermostPackage(defaultClientScopes = mattermostSso.defaultClientScopes): UDSPackage {
    return {
      apiVersion: "uds.dev/v1alpha1",
      kind: "Package",
      metadata: {
        name: "mattermost",
        namespace: "mattermost",
        uid: "mattermost-package",
        generation: 1,
      },
      spec: { sso: [{ ...mattermostSso, defaultClientScopes }] },
      status: { phase: Phase.Ready, observedGeneration: 1, ssoClients: [sso.clientId] },
    };
  }

  function mockStoredClient(stored: Partial<typeof existing> = existing) {
    mockFetch.mockImplementation(async (_url, { method }) =>
      method === "GET"
        ? { ...ok, data: [{ ...stored }] }
        : errorResponse(400, "Protected token claim"),
    );
  }

  function adminMethods() {
    return mockFetch.mock.calls
      .filter(([url]) => url.includes("/admin/realms/uds/clients"))
      .map(([, options]) => options.method);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
    resetCachedToken();
    UDSConfig.keycloakClientMode = KeycloakClientMode.SIGNED_JWT;
    mockFetch.mockResolvedValueOnce(okTokenResponse(makeJwt(Math.floor(Date.now() / 1000) + 3600)));
  });

  it.each([
    { name: "default scopes", scopes: ["openid", "profile", "email"] },
    { name: "a repeated scope", scopes: ["openid", "profile", "email", "email"] },
  ])("reuses an unchanged client and its secret with $name", async ({ scopes }) => {
    mockStoredClient();

    await expect(keycloak(mattermostPackage(scopes))).resolves.toEqual(
      new Map([[existing.clientId, existing]]),
    );

    expect(adminMethods()).toEqual(["GET"]);
    expect(mockK8sApply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ name: "mattermost-sso", namespace: "mattermost" }),
        data: { MM_OPENIDSETTINGS_SECRET: Buffer.from(existing.secret).toString("base64") },
      }),
    );
  });

  it("requires the existing client to be recorded in the requesting Package status", async () => {
    mockStoredClient();
    const pkg = mattermostPackage();
    delete pkg.status;

    await expect(keycloak(pkg)).rejects.toThrow("400");

    expect(adminMethods()).toContain("PUT");
    expect(mockK8sApply).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "**********"])(
    "fails before applying the Kubernetes Secret when Keycloak returns secret %j",
    async secret => {
      mockStoredClient({ ...existing, secret });

      await expect(keycloak(mattermostPackage())).rejects.toThrow(
        "Keycloak did not return a usable client secret for uds-swf-mattermost-openid",
      );

      expect(mockK8sApply).not.toHaveBeenCalled();
      expect(adminMethods()).toEqual(["GET", "GET"]);
    },
  );

  it.each([
    {
      field: "redirect URI",
      requested: { ...client, redirectUris: ["https://other.uds.dev/*"] },
      stored: existing,
    },
    {
      field: "default scope",
      requested: { ...client, defaultClientScopes: ["openid", "profile"] },
      stored: existing,
    },
    {
      field: "group restriction",
      requested: client,
      stored: {
        ...existing,
        attributes: { ...existing.attributes, "uds.core.groups": '{"anyOf":["team"]}' },
      },
    },
    {
      field: "requested mapper",
      requested: {
        ...client,
        protocolMappers: [{ ...mapper, config: { ...mapper.config, "user.attribute": "other" } }],
      },
      stored: existing,
    },
    {
      field: "stored mapper",
      requested: client,
      stored: {
        ...existing,
        protocolMappers: [
          {
            ...existing.protocolMappers[0],
            config: { ...mapper.config, "id.token.claim": "false" },
          },
        ],
      },
    },
    {
      field: "owner",
      requested: client,
      stored: {
        ...existing,
        attributes: { ...existing.attributes, "created-by": "uds-fleet-admin" },
      },
    },
    {
      field: "client ID",
      requested: { ...client, clientId: "other-client" },
      stored: { ...existing, clientId: "other-client" },
    },
  ])("still sends the requested update when the $field differs", async ({ requested, stored }) => {
    mockStoredClient(stored);

    await expect(credentialsCreateOrUpdate(requested, true)).rejects.toThrow("400");

    expect(adminMethods()).toEqual(["GET", "GET", "PUT"]);
    expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body)).toEqual(requested);
  });

  it("still sends a create through Keycloak validation if the previously synced client is missing", async () => {
    mockFetch
      .mockResolvedValueOnce({ ...ok, data: [] })
      .mockResolvedValueOnce(errorResponse(400, "Protected token claim"));

    await expect(credentialsCreateOrUpdate(client, true)).rejects.toThrow("400");

    expect(adminMethods()).toEqual(["GET", "POST"]);
    expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body)).toEqual(client);
  });

  it("sends an explicit request to remove the legacy mapper", async () => {
    const requested = { ...client, protocolMappers: [] };
    const updated = { ...existing, protocolMappers: [] };
    mockFetch
      .mockResolvedValueOnce({ ...ok, data: [existing] })
      .mockResolvedValueOnce({ ...ok, data: [existing] })
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: "No Content" })
      .mockResolvedValueOnce({ ...ok, data: [updated] });

    await expect(credentialsCreateOrUpdate(requested, true)).resolves.toEqual(updated);

    expect(adminMethods()).toEqual(["GET", "GET", "PUT", "GET"]);
    expect(JSON.parse(mockFetch.mock.calls.at(-2)![1].body)).toEqual(requested);
  });
});

describe("parseKeycloakToken", () => {
  it("should parse a valid JWT payload", () => {
    const jwt = makeJwt(9999999999);
    const parsed = parseKeycloakToken(jwt);
    expect(parsed.exp).toBe(9999999999);
  });
});

describe("readServiceAccountToken", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should read the SA token from the filesystem", async () => {
    const token = await readServiceAccountToken("/mock/path");
    expect(fs.promises.readFile).toHaveBeenCalledWith("/mock/path", "utf-8");
    expect(token).toBe("mock-sa-token");
  });

  it("should trim trailing whitespace from the token", async () => {
    vi.mocked(fs.promises.readFile).mockResolvedValueOnce("mock-sa-token\n");
    const token = await readServiceAccountToken("/mock/path");
    expect(token).toBe("mock-sa-token");
  });

  it("should throw a descriptive error when the file does not exist", async () => {
    vi.mocked(fs.promises.readFile).mockRejectedValueOnce(
      new Error("ENOENT: no such file or directory"),
    );

    await expect(readServiceAccountToken("/nonexistent")).rejects.toThrow(
      "Failed to read service account token at /nonexistent",
    );
  });

  it("should throw a descriptive error when the file is not readable", async () => {
    vi.mocked(fs.promises.readFile).mockRejectedValueOnce(new Error("EACCES: permission denied"));

    await expect(readServiceAccountToken("/restricted")).rejects.toThrow(
      "Failed to read service account token at /restricted",
    );
  });
});

describe("isCachedTokenValid", () => {
  beforeEach(() => resetCachedToken());

  it("should return false when no token is cached", () => {
    expect(isCachedTokenValid()).toBe(false);
  });

  it("should return true when cached token is not expired", async () => {
    UDSConfig.keycloakClientMode = KeycloakClientMode.CLIENT_SECRET;
    mockK8sGet.mockResolvedValue({
      data: { "uds-operator": Buffer.from("test-secret").toString("base64") },
    });
    const futureToken = makeJwt(Math.floor(Date.now() / 1000) + 3600);
    mockFetch.mockResolvedValue(okTokenResponse(futureToken));

    await credentialsGetAccessToken();
    expect(isCachedTokenValid()).toBe(true);
  });

  it("should return false when cached token is expired", async () => {
    UDSConfig.keycloakClientMode = KeycloakClientMode.CLIENT_SECRET;
    mockK8sGet.mockResolvedValue({
      data: { "uds-operator": Buffer.from("test-secret").toString("base64") },
    });
    const expiredToken = makeJwt(Math.floor(Date.now() / 1000) - 10);
    mockFetch.mockResolvedValue(okTokenResponse(expiredToken));

    await credentialsGetAccessToken();
    expect(isCachedTokenValid()).toBe(false);
  });
});

describe("getClientSecretToken", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetCachedToken();
  });

  it("should fetch a token using client secret", async () => {
    mockK8sGet.mockResolvedValue({
      data: { "uds-operator": Buffer.from("my-secret").toString("base64") },
    });
    mockFetch.mockResolvedValue(okTokenResponse("client-secret-token"));

    const token = await getClientSecretToken();

    expect(token).toBe("client-secret-token");
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("/realms/uds/protocol/openid-connect/token"),
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining("client_secret=my-secret"),
      }),
    );
  });

  it("should throw when the secret key is missing", async () => {
    mockK8sGet.mockResolvedValue({ data: {} });

    await expect(getClientSecretToken()).rejects.toThrow("Missing client secret");
  });

  it("should throw when the K8s secret does not exist", async () => {
    mockK8sGet.mockRejectedValue({ status: 404, message: "Not Found" });

    await expect(getClientSecretToken()).rejects.toThrow("Failed to retrieve secret");
  });

  it("should throw on Keycloak error response", async () => {
    mockK8sGet.mockResolvedValue({
      data: { "uds-operator": Buffer.from("my-secret").toString("base64") },
    });
    mockFetch.mockResolvedValue(errorResponse(401, "Unauthorized"));

    await expect(getClientSecretToken()).rejects.toThrow("401");
  });
});

describe("getSignedJwtToken", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetCachedToken();
  });

  it("should fetch a token using SA JWT assertion", async () => {
    mockFetch.mockResolvedValue(okTokenResponse("signed-jwt-token"));

    const token = await getSignedJwtToken();

    expect(token).toBe("signed-jwt-token");
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("/realms/uds/protocol/openid-connect/token"),
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining(
          "client_assertion_type=urn%3Aietf%3Aparams%3Aoauth%3Aclient-assertion-type%3Ajwt-bearer",
        ),
      }),
    );
    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining("client_assertion=mock-sa-token"),
      }),
    );
  });

  it("should throw on Keycloak error response", async () => {
    mockFetch.mockResolvedValue(errorResponse(400, "Bad Request"));

    await expect(getSignedJwtToken()).rejects.toThrow("400");
  });

  it("should throw when SA token file is missing", async () => {
    vi.mocked(fs.promises.readFile).mockRejectedValueOnce(
      new Error("ENOENT: no such file or directory"),
    );

    await expect(getSignedJwtToken()).rejects.toThrow("Failed to read service account token");
  });
});

describe("credentialsGetAccessToken", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetCachedToken();
  });

  it("should return cached token when valid", async () => {
    UDSConfig.keycloakClientMode = KeycloakClientMode.CLIENT_SECRET;
    mockK8sGet.mockResolvedValue({
      data: { "uds-operator": Buffer.from("s").toString("base64") },
    });
    const validToken = makeJwt(Math.floor(Date.now() / 1000) + 3600);
    mockFetch.mockResolvedValue(okTokenResponse(validToken));

    const first = await credentialsGetAccessToken();
    const second = await credentialsGetAccessToken();

    expect(first).toBe(second);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("should coalesce concurrent token refreshes", async () => {
    UDSConfig.keycloakClientMode = KeycloakClientMode.CLIENT_SECRET;
    mockK8sGet.mockResolvedValue({
      data: { "uds-operator": Buffer.from("s").toString("base64") },
    });
    const validToken = makeJwt(Math.floor(Date.now() / 1000) + 3600);
    mockFetch.mockResolvedValue(okTokenResponse(validToken));

    const [first, second, third] = await Promise.all([
      credentialsGetAccessToken(),
      credentialsGetAccessToken(),
      credentialsGetAccessToken(),
    ]);

    expect(first).toBe(second);
    expect(second).toBe(third);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  describe("CLIENT_SECRET mode", () => {
    beforeEach(() => {
      UDSConfig.keycloakClientMode = KeycloakClientMode.CLIENT_SECRET;
    });

    it("should use client secret authentication", async () => {
      mockK8sGet.mockResolvedValue({
        data: { "uds-operator": Buffer.from("secret").toString("base64") },
      });
      mockFetch.mockResolvedValue(okTokenResponse("cs-token"));

      const token = await credentialsGetAccessToken();

      expect(token).toBe("cs-token");
      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining("client_secret=secret"),
        }),
      );
    });
  });

  describe("SIGNED_JWT mode", () => {
    beforeEach(() => {
      UDSConfig.keycloakClientMode = KeycloakClientMode.SIGNED_JWT;
    });

    it("should use signed JWT authentication", async () => {
      mockFetch.mockResolvedValue(okTokenResponse("jwt-token"));

      const token = await credentialsGetAccessToken();

      expect(token).toBe("jwt-token");
      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining("client_assertion=mock-sa-token"),
        }),
      );
    });

    it("should not fall back on failure", async () => {
      mockFetch.mockResolvedValue(errorResponse(401, "Unauthorized"));

      await expect(credentialsGetAccessToken()).rejects.toThrow("401");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("should not fall back when SA token file is missing", async () => {
      vi.mocked(fs.promises.readFile).mockRejectedValueOnce(
        new Error("ENOENT: no such file or directory"),
      );

      await expect(credentialsGetAccessToken()).rejects.toThrow(
        "Failed to read service account token",
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("AUTO mode", () => {
    beforeEach(() => {
      UDSConfig.keycloakClientMode = KeycloakClientMode.AUTO;
    });

    it("should use signed JWT when it succeeds", async () => {
      mockFetch.mockResolvedValue(okTokenResponse("auto-jwt-token"));

      const token = await credentialsGetAccessToken();

      expect(token).toBe("auto-jwt-token");
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining("client_assertion=mock-sa-token"),
        }),
      );
    });

    it("should fall back to client secret on 401 auth error", async () => {
      mockFetch
        .mockResolvedValueOnce(errorResponse(401, "Unauthorized"))
        .mockResolvedValueOnce(okTokenResponse("auto-cs-token"));
      mockK8sGet.mockResolvedValue({
        data: { "uds-operator": Buffer.from("secret").toString("base64") },
      });

      const token = await credentialsGetAccessToken();

      expect(token).toBe("auto-cs-token");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("should fall back to client secret on 403 auth error", async () => {
      mockFetch
        .mockResolvedValueOnce(errorResponse(403, "Forbidden"))
        .mockResolvedValueOnce(okTokenResponse("auto-cs-token"));
      mockK8sGet.mockResolvedValue({
        data: { "uds-operator": Buffer.from("secret").toString("base64") },
      });

      const token = await credentialsGetAccessToken();

      expect(token).toBe("auto-cs-token");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("should throw on non-auth HTTP errors without falling back", async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(500, "Internal Server Error"));

      await expect(credentialsGetAccessToken()).rejects.toThrow("500");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("should throw on 400 without falling back", async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(400, "Bad Request"));

      await expect(credentialsGetAccessToken()).rejects.toThrow("400");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("should throw when SA token file is missing without falling back", async () => {
      vi.mocked(fs.promises.readFile).mockRejectedValueOnce(
        new Error("ENOENT: no such file or directory"),
      );

      await expect(credentialsGetAccessToken()).rejects.toThrow(
        "Failed to read service account token",
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("should throw when both methods fail", async () => {
      mockFetch
        .mockResolvedValueOnce(errorResponse(401, "Unauthorized"))
        .mockResolvedValueOnce(errorResponse(401, "Unauthorized"));
      mockK8sGet.mockResolvedValue({
        data: { "uds-operator": Buffer.from("secret").toString("base64") },
      });

      await expect(credentialsGetAccessToken()).rejects.toThrow("401");
    });
  });
});

describe("Admin API token recovery", () => {
  const client = { clientId: "test-client" };
  const existing = { ...client, id: "client-uuid" };
  const okClients = { ok: true, status: 200, statusText: "OK", data: [existing] };
  const adminUrl = "http://keycloak-http.keycloak.svc.cluster.local:8080/admin/realms/uds/clients";
  const firstToken = makeJwt(Math.floor(Date.now() / 1000) + 3600);
  const renewedToken = makeJwt(Math.floor(Date.now() / 1000) + 7200);

  beforeEach(() => {
    vi.clearAllMocks();
    resetCachedToken();
    UDSConfig.keycloakClientMode = KeycloakClientMode.SIGNED_JWT;
  });

  it.each([
    ["get", credentialsGet, "GET", `${adminUrl}?clientId=test-client`],
    ["create", credentialsCreate, "POST", adminUrl],
    ["update", credentialsUpdate, "PUT", `${adminUrl}/client-uuid`],
    ["delete", credentialsDelete, "DELETE", `${adminUrl}/client-uuid`],
  ] as const)("renews and retries %s once", async (_name, operation, method, targetUrl) => {
    mockFetch.mockResolvedValueOnce(okTokenResponse(firstToken));
    const needsLookup = method === "PUT" || method === "DELETE";
    const returnsClient = method === "POST" || method === "PUT";
    if (needsLookup) mockFetch.mockResolvedValueOnce(okClients);
    mockFetch
      .mockResolvedValueOnce(errorResponse(401, "Unauthorized"))
      .mockResolvedValueOnce(okTokenResponse(renewedToken))
      .mockResolvedValueOnce(okClients);
    if (returnsClient) mockFetch.mockResolvedValueOnce(okClients);

    await operation(client);

    const targetCalls = mockFetch.mock.calls.filter(
      ([url, options]) => url === targetUrl && (options as { method?: string }).method === method,
    );
    expect(targetCalls).toHaveLength(2);
    expect(
      targetCalls.map(
        ([, options]) => (options as { headers: Record<string, string> }).headers.Authorization,
      ),
    ).toEqual([`Bearer ${firstToken}`, `Bearer ${renewedToken}`]);
    expect(mockFetch).toHaveBeenCalledTimes(4 + Number(needsLookup) + Number(returnsClient));
  });

  it("completes deletion when a previous attempt already removed the client", async () => {
    mockFetch.mockResolvedValueOnce(okTokenResponse(firstToken)).mockResolvedValueOnce({
      ...okClients,
      data: [],
    });

    await credentialsDelete(client);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("completes deletion when the client disappears after lookup", async () => {
    mockFetch
      .mockResolvedValueOnce(okTokenResponse(firstToken))
      .mockResolvedValueOnce(okClients)
      .mockResolvedValueOnce(errorResponse(404, "Not Found"));

    await credentialsDelete(client);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("propagates renewal failures", async () => {
    mockFetch
      .mockResolvedValueOnce(okTokenResponse(firstToken))
      .mockResolvedValueOnce(errorResponse(401, "Unauthorized"))
      .mockResolvedValueOnce(errorResponse(401, "Unauthorized"));

    await expect(credentialsGet(client)).rejects.toThrow("401");
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("propagates a repeated 403 and clears the rejected renewed token", async () => {
    mockFetch
      .mockResolvedValueOnce(okTokenResponse(firstToken))
      .mockResolvedValueOnce(errorResponse(403, "Forbidden"))
      .mockResolvedValueOnce(okTokenResponse(renewedToken))
      .mockResolvedValueOnce(errorResponse(403, "Forbidden"));

    await expect(credentialsGet(client)).rejects.toThrow("403");
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(isCachedTokenValid()).toBe(false);
  });

  it.each([404, 500])("does not renew or clear the token for HTTP %s", async status => {
    mockFetch
      .mockResolvedValueOnce(okTokenResponse(firstToken))
      .mockResolvedValueOnce(errorResponse(status, "Failure"));

    await expect(credentialsGet(client)).rejects.toThrow(String(status));
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(isCachedTokenValid()).toBe(true);
  });

  it("does not evict a newer token when concurrent requests reject the stale one", async () => {
    let tokenCalls = 0;
    let rejectedRequests = 0;
    let releaseSecondRejectedRequest: (() => void) | undefined;
    const renewedRequestSucceeded = new Promise<void>(resolve => {
      releaseSecondRejectedRequest = resolve;
    });
    mockFetch.mockImplementation(
      async (url: string, options: { headers?: Record<string, string> }) => {
        if (url.includes("/protocol/openid-connect/token")) {
          return okTokenResponse(++tokenCalls === 1 ? firstToken : renewedToken);
        }
        if (options.headers?.Authorization === `Bearer ${firstToken}`) {
          if (++rejectedRequests === 2) await renewedRequestSucceeded;
          return errorResponse(401, "Unauthorized");
        }
        releaseSecondRejectedRequest?.();
        return { ok: true, status: 200, statusText: "OK", data: [existing] };
      },
    );

    await Promise.all([credentialsGet(client), credentialsGet(client)]);

    expect(tokenCalls).toBe(2);
    expect(isCachedTokenValid()).toBe(true);
    expect(await credentialsGetAccessToken()).toBe(renewedToken);
  });

  it.each([
    ["update", credentialsUpdate, "PUT", `${adminUrl}/client-uuid`],
    ["delete", credentialsDelete, "DELETE", `${adminUrl}/client-uuid`],
  ] as const)(
    "uses renewed GET credentials for %s",
    async (_name, operation, method, targetUrl) => {
      mockFetch
        .mockResolvedValueOnce(okTokenResponse(firstToken))
        .mockResolvedValueOnce(errorResponse(401, "Unauthorized"))
        .mockResolvedValueOnce(okTokenResponse(renewedToken))
        .mockResolvedValueOnce(okClients)
        .mockResolvedValueOnce(okClients);
      if (method === "PUT") mockFetch.mockResolvedValueOnce(okClients);

      await operation(client);

      const mutation = mockFetch.mock.calls.find(
        ([url, options]) => url === targetUrl && (options as { method?: string }).method === method,
      );
      expect((mutation?.[1] as { headers: Record<string, string> }).headers.Authorization).toBe(
        `Bearer ${renewedToken}`,
      );
      expect(mockFetch).toHaveBeenCalledTimes(method === "PUT" ? 6 : 5);
    },
  );
});
