/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import * as k8s from "@kubernetes/client-node";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

// Allow both deletion polls to finish in one hook, with time for API overhead.
vi.setConfig({ hookTimeout: 420000, testTimeout: 180000 });

const TEST_NAMESPACE = "envoy-gateway-e2e";
const GATEWAY_NAME = "uds-core-eg-e2e";
const TEST_PROXY_CONFIG = "uds-core-eg-e2e-proxy-config";
const DEFAULT_PROXY_CONFIG = "envoy-gateway-proxy-config";
const OWNING_GATEWAY_LABEL = "gateway.envoyproxy.io/owning-gateway-name";

const kc = new k8s.KubeConfig();
kc.loadFromDefault();

const core = kc.makeApiClient(k8s.CoreV1Api);
const customObjects = kc.makeApiClient(k8s.CustomObjectsApi);

type Condition = {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
};

type GatewayObject = k8s.KubernetesObject & {
  status?: {
    conditions?: Condition[];
  };
};

type CustomObject = k8s.KubernetesObject & {
  spec?: Record<string, unknown>;
};

function isConflict(error: unknown): boolean {
  return error instanceof k8s.ApiException && error.code === 409;
}

function isNotFound(error: unknown): boolean {
  return error instanceof k8s.ApiException && error.code === 404;
}

async function pollWithBackoff<T>(
  checkFn: () => Promise<T>,
  validateFn: (result: T) => boolean,
  description: string,
  timeoutMs: number,
  initialIntervalMs = 1000,
  maxIntervalMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let intervalMs = initialIntervalMs;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt++;
    console.log(`Attempt ${attempt}: ${description}...`);

    try {
      const result = await checkFn();
      if (validateFn(result)) {
        console.log(`Success: ${description}`);
        return result;
      }
      console.log(`Not ready, waiting ${intervalMs / 1000}s...`);
    } catch (error) {
      console.log(`Error: ${error}, retrying in ${intervalMs / 1000}s...`);
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, remainingMs)));
    intervalMs = Math.min(intervalMs * 2, maxIntervalMs);
  }

  throw new Error(`Timeout after ${timeoutMs / 1000}s waiting for: ${description}`);
}

async function createNamespace(): Promise<void> {
  try {
    await core.createNamespace({
      body: {
        metadata: {
          name: TEST_NAMESPACE,
          labels: {
            "app.kubernetes.io/name": "envoy-gateway-e2e",
            // Required for the proxy to complete xDS mTLS with the controller.
            "istio.io/dataplane-mode": "ambient",
          },
        },
      },
    });
  } catch (error) {
    if (!isConflict(error)) throw error;
  }

  await copyPrivateRegistrySecret();
}

// Mirrors the "private-registry" secret Zarf provisions automatically for
// namespaces it creates, needed here since this namespace is created directly.
async function copyPrivateRegistrySecret(): Promise<void> {
  const source = await core.readNamespacedSecret({ name: "private-registry", namespace: "zarf" });

  try {
    await core.createNamespacedSecret({
      namespace: TEST_NAMESPACE,
      body: {
        metadata: { name: "private-registry" },
        type: source.type,
        data: source.data,
      },
    });
  } catch (error) {
    if (!isConflict(error)) throw error;
  }
}

async function deleteNamespace(): Promise<void> {
  try {
    await core.deleteNamespace({ name: TEST_NAMESPACE });
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

async function deleteGateway(): Promise<void> {
  try {
    await customObjects.deleteNamespacedCustomObject({
      group: "gateway.networking.k8s.io",
      version: "v1",
      namespace: TEST_NAMESPACE,
      plural: "gateways",
      name: GATEWAY_NAME,
    });
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

async function waitForGatewayDeleted(): Promise<void> {
  await pollWithBackoff(
    async () => {
      try {
        await readGateway();
        return false;
      } catch (error) {
        if (isNotFound(error)) return true;
        throw error;
      }
    },
    deleted => deleted,
    `Gateway ${TEST_NAMESPACE}/${GATEWAY_NAME} deleted`,
    120000,
  );
}

async function deleteProxyConfig(): Promise<void> {
  try {
    await customObjects.deleteNamespacedCustomObject({
      group: "gateway.envoyproxy.io",
      version: "v1alpha1",
      namespace: TEST_NAMESPACE,
      plural: "envoyproxies",
      name: TEST_PROXY_CONFIG,
    });
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

function withClusterIPService(spec: Record<string, unknown>): Record<string, unknown> {
  const provider = { ...((spec.provider as Record<string, unknown> | undefined) ?? {}) };
  const kubernetes = {
    ...((provider.kubernetes as Record<string, unknown> | undefined) ?? {}),
  };
  const envoyService = {
    ...((kubernetes.envoyService as Record<string, unknown> | undefined) ?? {}),
    type: "ClusterIP",
  };

  kubernetes.envoyService = envoyService;
  provider.kubernetes = kubernetes;

  return { ...spec, provider };
}

// This suite verifies Gateway reconciliation and managed proxy readiness. When the
// flavor provides a default EnvoyProxy, use a per-Gateway ClusterIP override so
// teardown does not depend on a cloud load balancer controller. Otherwise, keep the
// existing GatewayClass behavior so the packaged Envoy image is used.
async function createProxyConfig(): Promise<boolean> {
  let defaultProxy: CustomObject;
  try {
    defaultProxy = (await customObjects.getNamespacedCustomObject({
      group: "gateway.envoyproxy.io",
      version: "v1alpha1",
      namespace: "envoy-gateway-system",
      plural: "envoyproxies",
      name: DEFAULT_PROXY_CONFIG,
    })) as CustomObject;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }

  if (!defaultProxy.spec) {
    throw new Error(`EnvoyProxy ${DEFAULT_PROXY_CONFIG} has no spec`);
  }

  await customObjects.createNamespacedCustomObject({
    group: "gateway.envoyproxy.io",
    version: "v1alpha1",
    namespace: TEST_NAMESPACE,
    plural: "envoyproxies",
    body: {
      apiVersion: "gateway.envoyproxy.io/v1alpha1",
      kind: "EnvoyProxy",
      metadata: {
        name: TEST_PROXY_CONFIG,
        namespace: TEST_NAMESPACE,
      },
      spec: withClusterIPService(defaultProxy.spec),
    },
  });

  return true;
}

async function waitForNamespaceDeleted(): Promise<void> {
  await pollWithBackoff(
    async () => {
      try {
        await core.readNamespace({ name: TEST_NAMESPACE });
        return false;
      } catch (error) {
        if (isNotFound(error)) return true;
        throw error;
      }
    },
    deleted => deleted,
    // Measured 117-159s on a busy cluster (cascading cleanup competing with everything
    // else deploying concurrently), so 120s isn't enough; 240s gives real margin.
    `namespace ${TEST_NAMESPACE} deleted`,
    240000,
  );
}

async function createGateway(useProxyConfig: boolean): Promise<void> {
  const spec: Record<string, unknown> = {
    gatewayClassName: "envoy-gateway",
    listeners: [
      {
        name: "udp-7777",
        protocol: "UDP",
        port: 7777,
      },
    ],
  };

  if (useProxyConfig) {
    spec.infrastructure = {
      parametersRef: {
        group: "gateway.envoyproxy.io",
        kind: "EnvoyProxy",
        name: TEST_PROXY_CONFIG,
      },
    };
  }

  await customObjects.createNamespacedCustomObject({
    group: "gateway.networking.k8s.io",
    version: "v1",
    namespace: TEST_NAMESPACE,
    plural: "gateways",
    body: {
      apiVersion: "gateway.networking.k8s.io/v1",
      kind: "Gateway",
      metadata: {
        name: GATEWAY_NAME,
      },
      spec,
    },
  });
}

async function readGateway(): Promise<GatewayObject> {
  return (await customObjects.getNamespacedCustomObject({
    group: "gateway.networking.k8s.io",
    version: "v1",
    namespace: TEST_NAMESPACE,
    plural: "gateways",
    name: GATEWAY_NAME,
  })) as GatewayObject;
}

function hasAcceptedCondition(gateway: GatewayObject): boolean {
  return (
    gateway.status?.conditions?.some(
      condition => condition.type === "Accepted" && condition.status === "True",
    ) ?? false
  );
}

async function listManagedPods(): Promise<k8s.V1Pod[]> {
  const pods = await core.listPodForAllNamespaces({
    labelSelector: `${OWNING_GATEWAY_LABEL}=${GATEWAY_NAME}`,
  });

  return pods.items;
}

async function listManagedServices(): Promise<k8s.V1Service[]> {
  const services = await core.listServiceForAllNamespaces({
    labelSelector: `${OWNING_GATEWAY_LABEL}=${GATEWAY_NAME}`,
  });

  return services.items;
}

function isPodReady(pod: k8s.V1Pod): boolean {
  return (
    pod.status?.conditions?.some(
      condition => condition.type === "Ready" && condition.status === "True",
    ) ?? false
  );
}

describe("Envoy Gateway", () => {
  let usesClusterIPOverride = false;

  beforeAll(async () => {
    await deleteGateway();
    await waitForGatewayDeleted();
    await deleteProxyConfig();
    await deleteNamespace();
    await waitForNamespaceDeleted();
    await createNamespace();
    usesClusterIPOverride = await createProxyConfig();
    await createGateway(usesClusterIPOverride);
  });

  afterAll(async () => {
    await deleteGateway();
    await waitForGatewayDeleted();
    await deleteProxyConfig();
    await deleteNamespace();
    await waitForNamespaceDeleted();
  });

  test("reconciles a UDP Gateway into managed Envoy infrastructure", async () => {
    const gateway = await pollWithBackoff(
      readGateway,
      hasAcceptedCondition,
      `Gateway ${TEST_NAMESPACE}/${GATEWAY_NAME} accepted`,
      120000,
    );

    expect(hasAcceptedCondition(gateway)).toBe(true);

    const services = await pollWithBackoff(
      listManagedServices,
      items => items.length > 0,
      `managed Envoy Service for Gateway ${GATEWAY_NAME}`,
      120000,
    );

    expect(services.length).toBeGreaterThan(0);
    if (usesClusterIPOverride) {
      expect(
        services.every(service => service.spec?.type === "ClusterIP"),
        "Expected the test Gateway service to use ClusterIP",
      ).toBe(true);
    }

    const pods = await pollWithBackoff(
      listManagedPods,
      items => items.some(isPodReady),
      `ready managed Envoy pod for Gateway ${GATEWAY_NAME}`,
      120000,
    );

    expect(pods.some(isPodReady)).toBe(true);
  });
});
