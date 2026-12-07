#!/usr/bin/env python3
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
"""Interrupt the deployment client at the Pepr watcher handoff on a disposable upgrade cluster."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import time


PEPR = "pepr-system"
WATCHER = "pepr-uds-core-watcher"
ADMISSION = "pepr-uds-core"
FIXTURE_NAMESPACE = "authservice-ambient-test-app"
FIXTURE_PACKAGE = "ambient-httpbin"
FIXTURE_SECRET = "sso-client-uds-core-ambient-httpbin"


def eventually(description, check, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.5)
    raise RuntimeError(f"Timed out waiting for {description}")


class Cluster:
    def __init__(self, uds):
        self.kubectl = [uds, "zarf", "tools", "kubectl", "--request-timeout=8s"]

    def get(self, namespace, resource, name):
        result = subprocess.run(
            [*self.kubectl, "-n", namespace, "get", resource, name, "--ignore-not-found", "-o", "json"],
            stdout=subprocess.PIPE, check=True, timeout=12,
        )
        return json.loads(result.stdout) if result.stdout.strip() else None

    def fixture(self):
        pkg = self.get(FIXTURE_NAMESPACE, "packages.uds.dev", FIXTURE_PACKAGE)
        if (not pkg or pkg.get("status", {}).get("phase") != "Ready"
                or pkg["status"].get("observedGeneration") != pkg["metadata"]["generation"]):
            return None
        secret = self.get(FIXTURE_NAMESPACE, "secret", FIXTURE_SECRET)
        credential = (secret or {}).get("data", {}).get("secret")
        if not credential:
            return None
        # The released fixture uses the default Keycloak Secret representation.
        # Keep only the credential digest in memory; never print Secret data.
        digest = hashlib.sha256(base64.b64decode(credential, validate=True)).digest()
        return pkg["metadata"]["uid"], secret["metadata"]["uid"], digest

    def require_nodeport_denial(self, authority):
        # This namespace has no NodePort exception for our probe. Match the
        # rejecting authority and policy reason so a transport error cannot pass.
        service = {
            "apiVersion": "v1", "kind": "Service",
            "metadata": {"generateName": "core-upgrade-probe-", "namespace": FIXTURE_NAMESPACE},
            "spec": {"type": "NodePort", "ports": [{"port": 80}]},
        }
        result = subprocess.run(
            [*self.kubectl, "create", "--dry-run=server", "-f", "-"],
            input=json.dumps(service), capture_output=True, text=True, timeout=12,
        )
        if (not result.returncode or authority not in result.stderr
                or "NodePort services are not allowed" not in result.stderr):
            raise RuntimeError(f"Expected {authority} to deny NodePort: {result.stderr.strip()}")


def stop_client(process):
    if process.poll() is None:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(timeout=10)


def interrupt_at_drain(command, env, watcher_uid, read_watcher):
    # Own the process group, including CLI helper children. In-cluster Jobs
    # continue exactly as they would when a deployment host disappears.
    process = subprocess.Popen(command, env=env, start_new_session=True)
    try:
        def draining():
            if process.poll() is not None:
                raise RuntimeError(f"First deployment exited before the watcher drained ({process.returncode})")
            watcher = read_watcher()
            if not watcher or watcher["metadata"]["uid"] != watcher_uid:
                raise RuntimeError("Released watcher disappeared or changed identity before interruption")
            return watcher["spec"].get("replicas") == 0

        eventually("the original Pepr watcher to scale to zero", draining, 900)
        stop_client(process)
        if process.returncode != -signal.SIGKILL:
            raise RuntimeError("The deployment client was not interrupted at the watcher handoff")
    finally:
        stop_client(process)


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").digest()


def run(uds, bundle, config, packages):
    bundle = bundle.resolve(strict=True)
    original_digest = file_digest(bundle)
    env = {**os.environ, "CLI_FEATURES": "NextMode=true"}
    command = [uds, "bundle", "deploy", str(bundle), "--config", str(config.resolve(strict=True)),
               "--packages", packages, "--force", "--skip-signature-verification"]
    cluster = Cluster(uds)

    def read_watcher():
        return cluster.get(PEPR, "deployment", WATCHER)

    watcher = read_watcher()
    admission = cluster.get(PEPR, "deployment", ADMISSION)
    if (not watcher or watcher["spec"].get("replicas", 1) < 1 or not admission
            or admission.get("status", {}).get("availableReplicas", 0) < 1
            or cluster.get("uds-system", "deployment", "uds-controller")):
        raise RuntimeError("Expected a released Core cluster with active Pepr and no Go controller")
    baseline = eventually("the released Package and SSO credential", cluster.fixture, 180)
    cluster.require_nodeport_denial('webhook "pepr-uds-core.pepr.dev"')

    print("Starting the candidate bundle and watching for the Pepr writer handoff", flush=True)
    interrupt_at_drain(command, env, watcher["metadata"]["uid"], read_watcher)
    if cluster.get("uds-system", "deployment", "uds-controller"):
        raise RuntimeError("The Go controller was already installed at interruption")
    old_admission = cluster.get(PEPR, "deployment", ADMISSION)
    if not old_admission or old_admission["metadata"]["uid"] != admission["metadata"]["uid"]:
        raise RuntimeError("Released admission deployment changed before verification")
    cluster.require_nodeport_denial('webhook "pepr-uds-core.pepr.dev"')
    if cluster.fixture() != baseline:
        raise RuntimeError("Package identity or SSO credential changed before retry")

    if file_digest(bundle) != original_digest:
        raise RuntimeError("The candidate bundle changed across the interruption")
    print("Retrying the interrupted deployment using the same local bundle", flush=True)
    process = subprocess.Popen(command, env=env, start_new_session=True)
    try:
        if process.wait(timeout=1800) != 0:
            raise RuntimeError("Retry of the interrupted bundle deployment failed")
    finally:
        stop_client(process)
    if read_watcher() or cluster.get(PEPR, "deployment", ADMISSION):
        raise RuntimeError("The released Core watcher or admission deployment survived retirement")
    go = cluster.get("uds-system", "deployment", "uds-controller")
    if not go or go.get("status", {}).get("availableReplicas", 0) < 1:
        raise RuntimeError("The replacement controller is unavailable after the retry")
    if eventually("the adopted Package and SSO credential", cluster.fixture, 180) != baseline:
        raise RuntimeError("Upgrade replaced the existing Package, its Secret, or its SSO credential")
    cluster.require_nodeport_denial("uds-native-service-profile")
    print("Verified the watcher handoff, legacy admission, Package identity, and retained SSO credential", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uds", default="uds", help="UDS CLI executable (defaults to uds on PATH)")
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--packages", required=True)
    args = parser.parse_args()
    run(args.uds, args.bundle, args.config, args.packages)
