/**
 * Copyright 2024-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import {
  KubeConfig,
  KubernetesObjectApi,
  type KubernetesObject,
  type V1OwnerReference,
} from "@kubernetes/client-node";
import { GenericClass, GenericKind, WatchCfg, WatchEvent } from "kubernetes-fluent-client";
import { WatcherType } from "kubernetes-fluent-client/dist/fluent/types";
import { K8s, kind } from "pepr";
import { WatchEventArgs } from "pepr/dist/lib/processors/watch-processor";
import { Logger } from "pino";
import { Sso, UDSPackage } from "../crd";

export const PROMETHEUS_PRINCIPAL =
  "cluster.local/ns/monitoring/sa/kube-prometheus-stack-prometheus";

/**
 * Watch configuration for use in KFC watches
 * This is primarily used for any watches occurring in admission pods
 */
export const watchCfg: WatchCfg = {
  resyncFailureMax: process.env.PEPR_RESYNC_FAILURE_MAX
    ? parseInt(process.env.PEPR_RESYNC_FAILURE_MAX, 10)
    : 5,
  resyncDelaySec: process.env.PEPR_RESYNC_DELAY_SECONDS
    ? parseInt(process.env.PEPR_RESYNC_DELAY_SECONDS, 10)
    : 5,
  lastSeenLimitSeconds: process.env.PEPR_LAST_SEEN_LIMIT_SECONDS
    ? parseInt(process.env.PEPR_LAST_SEEN_LIMIT_SECONDS, 10)
    : 300,
  relistIntervalSec: process.env.PEPR_RELIST_INTERVAL_SECONDS
    ? parseInt(process.env.PEPR_RELIST_INTERVAL_SECONDS, 10)
    : 600,
};

let kubernetesObjectApi: KubernetesObjectApi | undefined;

function getKubernetesObjectApi(): KubernetesObjectApi {
  if (!kubernetesObjectApi) {
    const kubeConfig = new KubeConfig();
    kubeConfig.loadFromDefault();
    kubernetesObjectApi = KubernetesObjectApi.makeApiClient(kubeConfig);
  }
  return kubernetesObjectApi;
}

/** Delete only the exact Kubernetes object version that was inspected. */
export async function deleteResourceIfUnchanged(resource: KubernetesObject): Promise<boolean> {
  const { uid, resourceVersion } = resource.metadata ?? {};
  if (!uid || !resourceVersion) {
    throw new Error(
      "Cannot safely delete a Kubernetes resource without its UID and resourceVersion",
    );
  }

  try {
    // The fluent client's Delete method does not expose Kubernetes DeleteOptions.
    await getKubernetesObjectApi().delete(
      resource,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { preconditions: { uid, resourceVersion } },
    );
    return true;
  } catch (error) {
    const status = (error as { code?: number } | undefined)?.code;
    if (status === 404 || status === 409) {
      return false;
    }
    throw error;
  }
}

export function registerWatchEventHandlers(
  watcher: WatcherType<GenericClass>,
  log: Logger,
  watchName: string,
) {
  const eventHandlers: {
    [K in WatchEvent]?: (arg: WatchEventArgs<K, GenericClass>) => void;
  } = {
    [WatchEvent.GIVE_UP]: err => {
      // If failure continues, log and exit
      log.error(
        `WatchEvent GiveUp (${watchName}): The watch has failed to start after several attempts: ${err.message}`,
      );
      process.exit(1);
    },
    [WatchEvent.DATA_ERROR]: err => log.warn(`WatchEvent DataError (${watchName}): ${err.message}`),
    [WatchEvent.RECONNECT]: retryCount =>
      log.debug(
        `WatchEvent Reconnect (${watchName}): Reconnecting watch after ${retryCount} attempt${retryCount === 1 ? "" : "s"}`,
      ),
    [WatchEvent.ABORT]: err => log.warn(`WatchEvent Abort (${watchName}): ${err.message}`),
    [WatchEvent.NETWORK_ERROR]: err =>
      log.warn(`WatchEvent NetworkError (${watchName}): ${err.message}`),
    [WatchEvent.LIST_ERROR]: err => log.warn(`WatchEvent ListError (${watchName}): ${err.message}`),
    [WatchEvent.WATCH_ERROR]: err =>
      log.warn(`WatchEvent WatchError (${watchName}): ${err.message}`),
  };
  Object.entries(eventHandlers).forEach(([event, handler]) => {
    watcher.events.on(event, handler);
  });
}

/**
 * Sanitize a resource name to make it a valid Kubernetes resource name.
 *
 * @param name the name of the resource to sanitize
 * @returns the sanitized resource name
 */
export function sanitizeResourceName(name: string) {
  return (
    name
      // The name must be lowercase
      .toLowerCase()
      // Replace sequences of non-alphanumeric characters with a single '-'
      .replace(/[^a-z0-9]+/g, "-")
      // Truncate the name to 250 characters
      .slice(0, 250)
      // Remove leading and trailing non-letter characters
      .replace(/^[^a-z]+|[^a-z]+$/g, "")
  );
}

/**
 * Get the owner reference for a custom resource
 * @param cr the custom resource to get the owner reference for
 * @returns the owner reference for the custom resource
 */
export function getOwnerRef(cr: GenericKind): V1OwnerReference[] {
  const { name, uid } = cr.metadata!;

  return [
    {
      apiVersion: cr.apiVersion!,
      kind: cr.kind!,
      uid: uid!,
      name: name!,
    },
  ];
}

/**
 * Purges orphaned Kubernetes resources of a specified kind within a namespace that do not match the provided generation.
 *
 * @template T
 * @param {string} generation - The generation label to retain.
 * @param {string} namespace - The namespace to search for resources.
 * @param {string} pkgName - The package name label to filter resources.
 * @param {T} kind - The Kubernetes resource kind to purge.
 * @param {Logger} log - Logger instance for logging debug messages.
 * @param additionalLabels - Optional label filters. A null value requires the label to be absent.
 * @param verifyRemoval - Preserve newer Package generations and require older resources to disappear.
 * @returns {Promise<void>} - A promise that resolves when the operation is complete.
 */
export async function purgeOrphans<T extends GenericClass>(
  generation: string,
  namespace: string,
  pkgName: string,
  kind: T,
  log: Logger,
  additionalLabels?: Record<string, string | null>,
  verifyRemoval = false,
) {
  let query = K8s(kind).InNamespace(namespace).WithLabel("uds/package", pkgName);

  if (additionalLabels) {
    for (const [key, value] of Object.entries(additionalLabels)) {
      query = value === null ? query.WithLabel(`!${key}`) : query.WithLabel(key, value);
    }
  }

  const fetchResources = () => query.Get();
  const resources = await retryWithDelay(fetchResources, log, 5, 1000);
  const isOrphan = (resource: InstanceType<T>) => {
    const label = resource.metadata?.labels?.["uds/generation"];
    if (verifyRemoval && Number(label) > Number(generation)) return false;
    return label !== generation;
  };

  for (const resource of resources.items) {
    const name = resource.metadata?.name;
    if (!name) {
      continue;
    }

    if (!isOrphan(resource)) {
      continue;
    }

    // Re-read the object before deleting it. The list can be stale while a
    // concurrent apply is updating the same named resource.
    const getCurrentResource = async (): Promise<InstanceType<T> | undefined> => {
      try {
        return await K8s(kind).InNamespace(namespace).Get(name);
      } catch (e) {
        if (e?.status === 404) {
          return undefined;
        }
        throw e;
      }
    };
    const currentResource = await retryWithDelay(getCurrentResource, log, 5, 1000);

    if (!currentResource?.metadata?.name) {
      continue;
    }

    const currentLabels = currentResource.metadata.labels ?? {};
    const stillMatchesSelector =
      currentLabels["uds/package"] === pkgName &&
      Object.entries(additionalLabels ?? {}).every(([key, value]) =>
        value === null ? currentLabels[key] === undefined : currentLabels[key] === value,
      );
    if (!stillMatchesSelector) {
      continue;
    }

    if (!isOrphan(currentResource)) {
      continue;
    }

    log.debug(
      { kind: currentResource.kind, namespace, name },
      `Deleting orphaned ${currentResource.kind!} ${currentResource.metadata!.name}`,
    );
    const deleted = await deleteResourceIfUnchanged(currentResource);
    if (!deleted) {
      log.debug(
        { kind: currentResource.kind, namespace, name },
        "Skipping orphan deletion because the resource changed or was already removed",
      );
    }
  }
  if (verifyRemoval) {
    const remaining = (await fetchResources()).items.find(isOrphan);
    if (remaining) {
      throw new Error(
        `Waiting for orphaned ${remaining.kind} ${namespace}/${remaining.metadata?.name} to disappear`,
      );
    }
  }
}

/**
 * Lightweight retry helper with a delay between attempts.
 *
 * @param {() => Promise<T>} fn - The async function to retry.
 * @param {Logger} log - Logger instance for logging debug messages.
 * @param {number} retries - Number of retry attempts.
 * @param {number} delayMs - Delay in milliseconds between attempts.
 * @returns {Promise<T>} - The result of the function if successful.
 * @throws {Error} - Throws an error after exhausting retries.
 */
export async function retryWithDelay<T>(
  fn: () => Promise<T>,
  log: Logger,
  retries = 5,
  delayMs = 2000,
): Promise<T> {
  let attempt = 0;
  while (attempt < retries) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      if (attempt >= retries) {
        throw err; // Exceeded retries, rethrow the error.
      }
      // We need to account for cases where we are receiving a rejected promise with undefined error
      let error = "Unknown Error";
      if (err) {
        error = `${JSON.stringify(err)}`;
        // Error responses from network calls (i.e. K8s().Get() will be this shape)
        if (err.data?.message) {
          error = err.data.message;
          // Other error types have a message
        } else if (err.message) {
          error = err.message;
        }
      }
      log.warn(
        { error },
        `Attempt ${attempt} of ${fn.name || "anonymous function"} failed, retrying in ${delayMs}ms.`,
      );
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  // This line should never be reached, but TypeScript wants it for safety.
  throw new Error("Retry loop exited unexpectedly without returning.");
}

/**
 * Node.js friendly base64 validator.
 *
 * @param {string} str - string to validate as base64
 * @returns {boolean} - The result of the validation.
 */
export function isBase64(str: string) {
  try {
    return Buffer.from(str, "base64").toString("base64") === str;
  } catch {
    return false;
  }
}

/**
 * Create a Kubernetes event for a resource
 *
 * @param resource The Kubernetes resource to create an event for
 * @param event Partial event object with optional type, reason, message, etc.
 * @param logger Logger instance for logging
 */
export async function createEvent(
  resource: GenericKind,
  event: Partial<kind.CoreEvent> = {},
  log: Logger,
): Promise<void> {
  const name = resource.metadata?.name;
  const namespace = resource.metadata?.namespace;
  const resourceKind = resource.kind;

  if (!name || !namespace || !resourceKind) {
    const error = new Error("Cannot create event: resource missing name, namespace, or kind");
    log.error(error.message);
    throw error;
  }

  // Create the event using CoreEvent type
  await K8s(kind.CoreEvent).Create({
    // Default values that can be overridden
    type: "Normal",
    reason: "Update",
    // User provided overrides
    ...event,
    // Fixed values that cannot be overridden
    metadata: {
      namespace,
      generateName: name,
    },
    involvedObject: {
      apiVersion: resource.apiVersion,
      kind: resourceKind,
      name,
      namespace,
      uid: resource.metadata?.uid,
    },
    firstTimestamp: new Date(),
    reportingComponent: "uds.dev/operator",
    reportingInstance: process.env.HOSTNAME,
  });
}

// Validate that namespace exists, optionally allowing for missing namespace
export async function validateNamespace(
  namespace: string,
  missingAllowed?: boolean,
): Promise<kind.Namespace | null> {
  try {
    return await K8s(kind.Namespace).Get(namespace);
  } catch (e) {
    if (e?.status === 404) {
      if (missingAllowed) {
        return null;
      } else {
        throw e;
      }
    } else {
      throw e;
    }
  }
}

/**
 * Get SSO clients with authservice enabled.
 * Host-based clients use the protected Service selector for network and waypoint policies.
 */
export function getAuthserviceClients(pkg: UDSPackage) {
  const list = pkg.spec?.sso || [];
  return list.flatMap(sso => {
    if (sso.enableAuthserviceSelector != null) return [sso];
    const exposure = getHostExposure(pkg, sso);
    return exposure?.selector ? [{ ...sso, enableAuthserviceSelector: exposure.selector }] : [];
  });
}

export function getHostExposure(pkg: UDSPackage, sso: Sso) {
  const host = sso.authservice?.host?.exposeHost;
  return host === undefined ? undefined : pkg.spec?.network?.expose?.find(e => e.host === host);
}

/**
 * A simple promise-chain mutex for serializing async operations.
 * Call acquire() to get a release function; call release() when done.
 */
export class Mutex {
  private current = Promise.resolve();

  async acquire(): Promise<() => void> {
    let release!: () => void;

    const next = new Promise<void>(resolve => {
      release = resolve;
    });

    const prev = this.current;
    this.current = this.current.then(() => next);

    await prev;
    return release;
  }
}
