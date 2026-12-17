/**
 * Copyright 2025-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import fs from "fs";
import { isDeepStrictEqual } from "node:util";
import { fetch, K8s, kind } from "pepr";
import { UDSConfig } from "../../config/config";
import { KeycloakClientMode } from "../../config/types";
import { Client } from "../types";
import { baseUrl, isAuthError, KeycloakHttpError, log, throwErrorIfNeeded } from "./common";

export interface ClientWithId extends Client {
  id: string;
}

export interface KeycloakAccessTokenResponse {
  access_token: string;
}

export function parseKeycloakToken(token: string) {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64").toString()) as KeycloakToken;
}

const clientsAdminUrl = `${baseUrl}/admin/realms/uds/clients`;
const clientCredentialsUrl = `${baseUrl}/realms/uds/protocol/openid-connect/token`;
const SECRET_NAMESPACE = "keycloak";
const SECRET_NAME = "keycloak-client-secrets";
const REDACTED_CLIENT_SECRET = "**********";
export const UDS_OPERATOR_CLIENT_ID = "uds-operator";
export const SA_TOKEN_PATH = "/var/run/secrets/keycloak/token";
let cachedToken: string | null = null;
let cachedTokenExp: number = 0;
let tokenRefreshPromise: Promise<string> | null = null;

export interface KeycloakToken {
  exp: number;
  resource_access: {
    "realm-management": {
      roles: string[];
    };
    [key: string]: unknown;
  };

  [key: string]: unknown;
}

export function resetCachedToken() {
  cachedToken = null;
  cachedTokenExp = 0;
}

export function isCachedTokenValid(): boolean {
  if (!cachedToken) return false;
  return cachedTokenExp > Math.floor(Date.now() / 1000) + 5;
}

export async function readServiceAccountToken(path: string = SA_TOKEN_PATH): Promise<string> {
  try {
    return (await fs.promises.readFile(path, "utf-8")).trim();
  } catch (e) {
    throw new Error(
      `Failed to read service account token at ${path}. Is the projected volume mounted?`,
      { cause: e },
    );
  }
}

export async function getClientSecretToken(): Promise<string> {
  let secret;
  try {
    secret = await K8s(kind.Secret).InNamespace(SECRET_NAMESPACE).Get(SECRET_NAME);
  } catch (e) {
    throw new Error(`Failed to retrieve secret ${SECRET_NAMESPACE}/${SECRET_NAME}`, { cause: e });
  }
  const encodedSecret = secret.data?.[UDS_OPERATOR_CLIENT_ID];
  if (!encodedSecret) throw new Error("Missing client secret");

  const clientSecret = Buffer.from(encodedSecret, "base64").toString("utf-8");
  const params = new URLSearchParams();
  params.append("grant_type", "client_credentials");
  params.append("client_id", UDS_OPERATOR_CLIENT_ID);
  params.append("client_secret", clientSecret);

  const response = await fetch<KeycloakAccessTokenResponse>(clientCredentialsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  await throwErrorIfNeeded(response);
  return response.data.access_token;
}

export async function getSignedJwtToken(): Promise<string> {
  const saToken = await readServiceAccountToken();
  const params = new URLSearchParams();
  params.append("grant_type", "client_credentials");
  params.append("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
  params.append("client_assertion", saToken);

  const response = await fetch<KeycloakAccessTokenResponse>(clientCredentialsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  await throwErrorIfNeeded(response);
  return response.data.access_token;
}

function cacheToken(token: string) {
  cachedToken = token;
  try {
    cachedTokenExp = parseKeycloakToken(token).exp;
  } catch (e) {
    log.warn(e, "Failed to parse token expiry, token will not be cached");
    cachedTokenExp = 0;
  }
}

async function refreshToken(): Promise<string> {
  const mode = UDSConfig.keycloakClientMode;

  switch (mode) {
    case KeycloakClientMode.SIGNED_JWT: {
      const token = await getSignedJwtToken();
      cacheToken(token);
      return token;
    }

    case KeycloakClientMode.CLIENT_SECRET: {
      const token = await getClientSecretToken();
      cacheToken(token);
      return token;
    }

    case KeycloakClientMode.AUTO:
    default:
      try {
        const token = await getSignedJwtToken();
        cacheToken(token);
        return token;
      } catch (e) {
        if (!isAuthError(e)) {
          throw e;
        }
        log.warn(e, "Signed JWT authentication failed, falling back to client secret");
        const token = await getClientSecretToken();
        cacheToken(token);
        return token;
      }
  }
}

export async function credentialsGetAccessToken(): Promise<string> {
  if (isCachedTokenValid()) return cachedToken!;

  if (tokenRefreshPromise) return tokenRefreshPromise;

  tokenRefreshPromise = refreshToken().finally(() => {
    tokenRefreshPromise = null;
  });

  return tokenRefreshPromise;
}

async function authenticatedFetch<T>(
  url: string,
  options: NonNullable<Parameters<typeof fetch>[1]>,
) {
  for (let attempt = 0; ; attempt++) {
    const token = await credentialsGetAccessToken();
    const response = await fetch<T>(url, {
      ...options,
      headers: { ...options.headers, Authorization: `Bearer ${token}` },
    });
    const authRejected = response.status === 401 || response.status === 403;

    if (authRejected && cachedToken === token) resetCachedToken();
    if (!authRejected || attempt === 1) {
      await throwErrorIfNeeded(response);
      return response;
    }

    log.warn(
      `Keycloak Admin API returned ${response.status}; refreshing credentials and retrying once`,
    );
  }
}

export async function credentialsCreateOrUpdate(
  client: Partial<Client>,
  previouslySyncedByPackage = false,
) {
  log.info(`credentialsCreateOrUpdate: creating/updating client ${client.clientId}`);
  const existing = await credentialsGet(client);
  if (!existing) return credentialsCreate(client);

  // Skip rewriting the legacy mapper for a client this Package already synced.
  if (
    previouslySyncedByPackage &&
    existing.id &&
    existingMattermostClientMatches(client, existing)
  ) {
    if (
      !existing.publicClient &&
      (!existing.secret?.trim() || existing.secret === REDACTED_CLIENT_SECRET)
    ) {
      throw new Error(`Keycloak did not return a usable client secret for ${existing.clientId}`);
    }
    log.debug(
      `credentialsCreateOrUpdate: reusing unchanged Mattermost client ${existing.clientId}`,
    );
    return existing;
  }

  return credentialsUpdate(client);
}

export async function credentialsCreate(client: Partial<Client>) {
  log.info(`credentialsCreate: creating client ${client.clientId}`);
  await authenticatedFetch(clientsAdminUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(client),
  });
  return credentialsGet(client);
}

export async function credentialsGet(client: Partial<Client>) {
  log.info(`credentialsGet: retrieving client ${client.clientId}`);
  const url = `${clientsAdminUrl}?clientId=${encodeURIComponent(client.clientId!)}`;
  // There's no Client GET REST endpoint that obtains a client based on client_id (the logical client name, like uds-operator).
  // All Admin REST endpoints for client operator on the database Client ID, which is a UUID. The only interface that allows to
  // obtain the Client using the client_id is the collection interface which returns a singular collection with
  // the Client in it.
  const response = await authenticatedFetch<ClientWithId[]>(url, {
    method: "GET",
    headers: { "Content-Type": "application/json" },
  });
  return response.data[0];
}

const LEGACY_MATTERMOST_SUBJECT_CONFIG = {
  "introspection.token.claim": "true",
  "userinfo.token.claim": "true",
  "user.attribute": "mattermostid",
  "id.token.claim": "true",
  "lightweight.claim": "true",
  "access.token.claim": "true",
  "claim.name": "sub",
  "jsonType.label": "String",
};

function existingMattermostClientMatches(client: Partial<Client>, existing: ClientWithId): boolean {
  const [requested] = client.protocolMappers ?? [];
  const [stored] = existing.protocolMappers ?? [];
  if (
    client.clientId !== "uds-swf-mattermost-openid" ||
    existing.attributes?.["created-by"] !== UDS_OPERATOR_CLIENT_ID ||
    client.protocolMappers?.length !== 1 ||
    existing.protocolMappers?.length !== 1 ||
    requested?.name !== "mattermostid-sub" ||
    requested.protocol !== "openid-connect" ||
    requested.protocolMapper !== "oidc-usermodel-attribute-mapper" ||
    !isDeepStrictEqual(requested.config, LEGACY_MATTERMOST_SUBJECT_CONFIG) ||
    !stored ||
    stored.name !== requested.name ||
    stored.protocol !== requested.protocol ||
    stored.protocolMapper !== requested.protocolMapper ||
    (stored.consentRequired ?? false) !== (requested.consentRequired ?? false) ||
    !isDeepStrictEqual(stored.config, requested.config)
  ) {
    return false;
  }

  const requestedKeys = Object.keys(client) as (keyof Client)[];
  return requestedKeys.every(key => {
    switch (key) {
      case "protocolMappers":
        // The mapper was compared above without Keycloak's generated ID.
        return true;
      case "attributes":
        // Keycloak omits empty attributes, including the operator's empty group rule.
        return Object.entries(client.attributes ?? {}).every(
          ([name, value]) => (existing.attributes?.[name] ?? "") === value,
        );
      case "defaultClientScopes":
      case "optionalClientScopes":
      case "redirectUris":
      case "webOrigins": {
        const requestedValues = client[key];
        const storedValues = existing[key];
        // Keycloak stores scopes and URIs without ordering or duplicates.
        if (Array.isArray(requestedValues) && Array.isArray(storedValues)) {
          return isDeepStrictEqual(new Set(requestedValues), new Set(storedValues));
        }
        break;
      }
    }
    return isDeepStrictEqual(client[key], existing[key]);
  });
}

export async function credentialsUpdate(client: Partial<Client>) {
  log.info(`credentialsUpdate: updating client ${client.clientId}`);
  const existing = await credentialsGet(client);
  if (!existing || !existing.id) {
    throw new Error(`Failed to retrieve existing client, ${client.clientId}`);
  }
  const url = `${clientsAdminUrl}/${encodeURIComponent(existing.id)}`;
  await authenticatedFetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(client),
  });
  return credentialsGet(client);
}

export async function credentialsDelete(client: Partial<Client>) {
  log.info(`credentialsDelete: deleting client ${client.clientId}`);
  const existing = await credentialsGet(client);
  if (!existing) return;
  if (!existing.id) {
    throw new Error(`Failed to retrieve existing client, ${client.clientId}`);
  }
  const url = `${clientsAdminUrl}/${encodeURIComponent(existing.id)}`;
  try {
    await authenticatedFetch(url, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    if (!(error instanceof KeycloakHttpError && error.httpStatus === 404)) throw error;
  }
}
