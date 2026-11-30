# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

"""Exercise cleanup with command fixtures; no cluster or network is used."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("cleanup-udp-expose.sh")
STUB = r'''#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys

path = Path(os.environ["CLEANUP_TEST_STATE"])
state = json.loads(path.read_text())
args = sys.argv[1:]
assert args[:3] == ["zarf", "tools", "kubectl"], args
assert "--request-timeout=15s" in args, args
cache = next(arg for arg in args if arg.startswith("--cache-dir="))
assert cache not in state["caches"], "discovery cache was reused"
state["caches"].append(cache)
args = [arg for arg in args[3:] if not arg.startswith(("--cache-dir=", "--request-timeout="))]
key = " ".join(args)
state["calls"].append(key)
count = state["calls"].count(key)
scenario = state["scenario"]

def done(output="", status=0):
    path.write_text(json.dumps(state))
    print(output, file=sys.stderr if status else sys.stdout)
    sys.exit(status)

stage = ("ready" if "--raw=/readyz" in args else
         "packages-crd" if args[:3] == ["get", "crd", "packages.uds.dev"] else
         "gateway-crd" if args[:2] == ["get", "crd"] else
         "delete" if args[0] == "delete" else
         "gateway" if args[0] == "get" else "wait")
if (stage == state.get("fail_stage") and (stage != "delete" or args[2] == "curl-pkg-udp-server")
        and (count == 1 or scenario == "exhausted")):
    if scenario == "forbidden":
        done("couldn't get current server API group list: Forbidden", 1)
    if scenario == "unauthorized":
        done("Unauthorized", 1)
    if scenario == "finalizer":
        done("error: timed out waiting for the condition", 1)
    if scenario == "permanent":
        done("invalid resource name", 1)
    if scenario == "discovery":
        done("error: the server doesn't have a resource type", 1)
    if scenario == "refused":
        done("The connection to the server 127.0.0.1:6443 was refused - did you specify the right host or port?", 1)
    if scenario == "acceptedEOF":
        state["deleted"].append(args[2])
    done("Error from server (ServiceUnavailable)" if scenario == "503" else "unexpected EOF", 1)

if stage == "ready":
    done("ok")
if stage in ["packages-crd", "gateway-crd"]:
    if scenario == "missing" or scenario == "warning-missing":
        if scenario == "warning-missing":
            print("Warning: test warning", file=sys.stderr)
        done()
    done("customresourcedefinition.apiextensions.k8s.io/" + args[2])
if stage == "delete":
    assert "--ignore-not-found" in args and "--wait=true" in args and "--timeout=2m" in args
    if args[2] not in state["deleted"]:
        state["deleted"].append(args[2])
    done()
if stage == "gateway":
    done("" if scenario == "no-gateway" else "gateway.gateway.networking.k8s.io/envoy-default-gateway")
assert "--for=delete" in args and "--timeout=5m" in args, args
done()
'''


class CleanupTest(unittest.TestCase):
    def run_cleanup(self, scenario, fail_stage=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state_file = root / "state.json"
            state_file.write_text(json.dumps({
                "scenario": scenario, "fail_stage": fail_stage,
                "calls": [], "caches": [], "deleted": [],
            }))
            uds = root / "uds"
            uds.write_text(STUB)
            uds.chmod(0o755)
            sleep = root / "sleep"
            sleep.write_text('#!/bin/sh\nprintf "%s\\n" "$1" >> "$CLEANUP_TEST_SLEEPS"\n')
            sleep.chmod(0o755)
            sleeps = root / "sleeps"
            result = subprocess.run(
                ["bash", str(SCRIPT)], capture_output=True, text=True, timeout=10,
                env={**os.environ, "PATH": str(root) + os.pathsep + os.environ["PATH"],
                     "CLEANUP_TEST_STATE": str(state_file), "CLEANUP_TEST_SLEEPS": str(sleeps)},
            )
            state = json.loads(state_file.read_text())
            state["sleeps"] = sleeps.read_text().splitlines() if sleeps.exists() else []
            for cache in state["caches"]:
                self.assertFalse(Path(cache.split("=", 1)[1]).exists(), "temporary cache leaked")
            return result, state

    def test_success_and_recovery(self):
        cases = [("success", None), ("no-gateway", None), ("acceptedEOF", "delete"), ("refused", "ready")]
        cases += [("503", stage) for stage in ["ready", "packages-crd", "gateway-crd", "gateway", "wait"]]
        cases += [("discovery", stage) for stage in ["delete", "gateway"]]
        for scenario, stage in cases:
            with self.subTest(scenario=scenario, stage=stage):
                result, state = self.run_cleanup(scenario, stage)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(sorted(state["deleted"]), ["curl-pkg-udp-allow", "curl-pkg-udp-server"])
                if stage:
                    self.assertEqual(state["sleeps"], ["2"])
                if scenario == "no-gateway":
                    self.assertFalse(any(call.startswith("wait ") for call in state["calls"]))

    def test_absence_is_success_and_warnings_are_not_resource_names(self):
        for scenario in ["missing", "warning-missing"]:
            with self.subTest(scenario=scenario):
                result, state = self.run_cleanup(scenario)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(state["deleted"], [])
                self.assertEqual(len(state["calls"]), 3)

    def test_permanent_errors_fail_without_retry(self):
        for scenario, stage in [("forbidden", "packages-crd"), ("unauthorized", "ready"),
                                ("permanent", "gateway"), ("finalizer", "delete"), ("finalizer", "wait")]:
            with self.subTest(scenario=scenario, stage=stage):
                result, state = self.run_cleanup(scenario, stage)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(state["sleeps"], [])

    def test_temporary_failure_exhausts_five_attempts(self):
        for stage in ["ready", "packages-crd", "delete", "gateway-crd", "gateway", "wait"]:
            with self.subTest(stage=stage):
                result, state = self.run_cleanup("exhausted", stage)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("exhausted", result.stderr)
                self.assertEqual(state["sleeps"], ["2", "4", "8", "10"])
                self.assertEqual(state["calls"].count(state["calls"][-1]), 5)


if __name__ == "__main__":
    unittest.main()
