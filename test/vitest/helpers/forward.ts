/**
 * Copyright 2024-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import * as k8s from "@kubernetes/client-node";
import { K8s, kind } from "kubernetes-fluent-client";
import * as net from "net";

const kc = new k8s.KubeConfig();
kc.loadFromDefault();

// Fail fast if kubeconfig cannot be loaded or no context is set
if (!kc.getCurrentContext()) {
  throw new Error(
    "No current Kubernetes context found. Ensure KUBECONFIG is set or in-cluster config is available.",
  );
}

const forward = new k8s.PortForward(kc);

const MAX_POD_LOOKUP_ATTEMPTS = 3;
const POD_LOOKUP_RETRY_DELAY_MS = 2000;

interface ForwardResult {
  server: net.Server;
  url: string;
}

function isPodReadyForForward(pod: kind.Pod): boolean {
  if (pod.metadata?.deletionTimestamp) {
    return false;
  }

  if (pod.status?.phase !== "Running") {
    return false;
  }

  return (
    pod.status.conditions?.some(
      condition => condition.type === "Ready" && condition.status === "True",
    ) ?? false
  );
}

export async function getPodFromService(
  svc: string,
  namespace: string,
  maxAttempts: number = MAX_POD_LOOKUP_ATTEMPTS,
  retryDelayMs: number = POD_LOOKUP_RETRY_DELAY_MS,
): Promise<string> {
  const attempts = Math.max(1, maxAttempts);
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const service = await K8s(kind.Service).InNamespace(namespace).Get(svc);
      const labelSelector = service.spec?.selector;

      if (!labelSelector || Object.keys(labelSelector).length === 0) {
        throw new Error(`No label selectors found for service: ${namespace}/${svc}`);
      }

      let podsQuery = K8s(kind.Pod).InNamespace(namespace);
      for (const key in labelSelector) {
        podsQuery = podsQuery.WithLabel(key, labelSelector[key]);
      }

      const pods = await podsQuery.Get();
      if (pods.items.length === 0) {
        throw new Error(`No pods found for service: ${namespace}/${svc}`);
      }

      const readyPod = pods.items.find(
        pod => isPodReadyForForward(pod) && Boolean(pod.metadata?.name),
      );
      if (!readyPod?.metadata?.name) {
        const podSummaries = pods.items.map(pod => {
          const name = pod.metadata?.name ?? "<unnamed>";
          const phase = pod.status?.phase ?? "Unknown";
          const ready =
            pod.status?.conditions?.find(condition => condition.type === "Ready")?.status ??
            "Unknown";
          const terminating = pod.metadata?.deletionTimestamp ? ", terminating" : "";
          return `${name} (phase=${phase}, ready=${ready}${terminating})`;
        });
        throw new Error(
          `No running and ready pods found for service ${namespace}/${svc}; candidates: ${podSummaries.join(", ")}`,
        );
      }

      return readyPod.metadata.name;
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `Attempt ${attempt}/${attempts} to find ready pod for ${namespace}/${svc} failed (${msg}); retrying in ${retryDelayMs}ms...`,
        );
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      }
    }
  }

  // Type guard to check if `lastError` is an instance of `Error`
  if (lastError instanceof Error) {
    throw new Error(`Failed to get pod from service ${svc}: ${lastError.message}`);
  }
  throw new Error(`Unknown error occurred while fetching pod from service ${svc}`);
}

export async function getForward(
  service: string,
  namespace: string,
  port: number,
): Promise<ForwardResult> {
  try {
    const podName = await getPodFromService(service, namespace);

    return await new Promise<ForwardResult>((resolve, reject) => {
      const server = net.createServer(socket => {
        socket.on("error", (err: Error) => {
          console.error(
            `port-forward socket error (${namespace}/${podName}:${port}): ${err.message}`,
          );
        });
        // Surface port-forward setup errors on the socket so callers can see failures quickly
        void forward
          .portForward(namespace, podName, [port], socket, null, socket)
          .catch((err: unknown) => {
            const msg =
              err instanceof Error
                ? err.message
                : typeof err === "object" && err !== null && "message" in err
                  ? String((err as { message: unknown }).message)
                  : JSON.stringify(err);
            socket.destroy(new Error(`portForward failed: ${msg}`));
          });
      });

      server.on("error", (err: unknown) => {
        if (err instanceof Error) {
          reject(new Error(`Error binding to local port for forward: ${err.message}`));
        } else {
          reject(new Error("Unknown error occurred while binding local port for forward"));
        }
      });

      // Allow the OS to automatically select a port
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (
          !address ||
          typeof address !== "object" ||
          address.address === undefined ||
          address.port === undefined
        ) {
          reject(new Error("Failed to determine local port for forward"));
          server.close();
          return;
        }

        const localPort = address.port;
        // Allow the process to exit even if the server is still open (tests should close it explicitly)
        server.unref();
        resolve({ server, url: `http://localhost:${localPort}` });
      });
    });
  } catch (err) {
    if (err instanceof Error) {
      throw new Error(`Failed to setup port forwarding for service ${service}: ${err.message}`);
    } else {
      throw new Error(
        `Unknown error occurred while setting up port forwarding for service ${service}`,
      );
    }
  }
}

export function closeForward(server: net.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err: unknown) => {
      // Type guard to check if `err` is an instance of `Error`
      if (err instanceof Error) {
        reject(new Error(`Failed to close server: ${err.message}`));
      } else if (err) {
        reject(new Error("Unknown error occurred while closing the server"));
      } else {
        resolve();
      }
    });
  });
}
