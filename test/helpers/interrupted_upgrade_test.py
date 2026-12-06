# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import Mock, patch

import interrupted_upgrade as upgrade


class RehearsalTests(unittest.TestCase):
    def test_cli_entrypoint_finds_installed_uds_outside_checkout(self):
        with tempfile.TemporaryDirectory() as directory:
            cwd = Path(directory)
            bindir = cwd / "installed tools"
            bindir.mkdir()
            cli = bindir / "uds"
            cli.write_text('#!/bin/sh\nprintf "%s\\n" "$@" >> "$UDS_CALLS"\n')
            cli.chmod(0o755)
            bundle = cwd / "candidate bundle.tar.zst"
            config = cwd / "test config.uds.hcl"
            bundle.touch()
            config.touch()
            calls = cwd / "calls"
            result = subprocess.run(
                [sys.executable, str(Path(upgrade.__file__).resolve()), "--bundle", str(bundle),
                 "--config", str(config), "--packages", "core_base"],
                cwd=cwd, capture_output=True, text=True,
                env={**os.environ, "PATH": str(bindir), "UDS_CALLS": str(calls)},
            )
            # A successful CLI lookup reaches the Pepr precondition; this fake
            # returns no watcher or admission deployment, exactly like an empty cluster.
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Expected a released Core cluster", result.stderr)
            self.assertIn(upgrade.WATCHER, calls.read_text().splitlines())

    def test_interrupted_process_group_retries_identical_bundle_and_checks_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            args_log = path / "deployments"
            bundle = path / "candidate.tar.zst"
            bundle.write_bytes(b"candidate")
            config = path / "config.uds.hcl"
            config.touch()
            cli = path / "uds"
            child_code = f"import pathlib, time; time.sleep(2); pathlib.Path({str(path / 'survived')!r}).touch()"
            # The first deploy and its helper are real subprocesses. If the
            # test only kills the CLI parent, the helper writes "survived".
            cli.write_text(textwrap.dedent(f"""\
                #!{sys.executable}
                import json, os, subprocess, sys, time
                from pathlib import Path
                calls = Path({str(args_log)!r})
                first = not calls.exists()
                if first:
                    subprocess.Popen([sys.executable, "-c", {child_code!r}])
                with calls.open("a") as file:
                    print(json.dumps([sys.argv[1:], os.environ["CLI_FEATURES"]]), file=file)
                time.sleep(60 if first else 2)
            """))
            cli.chmod(0o755)

            class TestCluster:
                def __init__(self):
                    self.denials = []
                    self.snapshots = 0

                def get(self, namespace, resource, name):
                    runs = len(args_log.read_text().splitlines()) if args_log.exists() else 0
                    if name == upgrade.WATCHER:
                        return None if runs == 2 else {"metadata": {"uid": "watcher"}, "spec": {"replicas": 1 - runs}}
                    if name == upgrade.ADMISSION:
                        return None if runs == 2 else {"metadata": {"uid": "admission"}, "status": {"availableReplicas": 2}}
                    if name == "uds-controller":
                        return {"status": {"availableReplicas": 2}} if runs == 2 else None
                    raise AssertionError((namespace, resource, name))

                def fixture(self):
                    self.snapshots += 1
                    return "package-uid", "secret-uid", b"digest"

                def require_nodeport_denial(self, authority):
                    self.denials.append(authority)

            cluster = TestCluster()
            with patch.object(upgrade, "Cluster", return_value=cluster):
                upgrade.run(str(cli), bundle, config, "core_base,core_monitoring")
            calls = [json.loads(line) for line in args_log.read_text().splitlines()]
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0], calls[1])
            self.assertIn(str(bundle), calls[0][0])
            self.assertEqual(calls[0][1], "NextMode=true")
            self.assertFalse((path / "survived").exists())
            self.assertEqual(cluster.snapshots, 3)
            self.assertEqual(cluster.denials, ['webhook "pepr-uds-core.pepr.dev"'] * 2 + ["uds-native-service-profile"])

    def test_substituted_bundle_and_rotated_credential_fail_the_rehearsal(self):
        for changed in ["bundle", "credential"]:
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as directory:
                bundle = Path(directory) / "candidate.tar.zst"
                bundle.write_bytes(b"original bundle")
                admission = {"metadata": {"uid": "old"}, "status": {"availableReplicas": 2}}
                watcher = {"metadata": {"uid": "original"}, "spec": {"replicas": 1}}
                replacement = {"status": {"availableReplicas": 2}}
                cluster = Mock()
                cluster.get.side_effect = [watcher, admission, None, None, admission, None, None, replacement]
                cluster.fixture.side_effect = [("p", "s", b"original")] * 2 + [("p", "s", b"rotated")]

                def interrupt(*_):
                    if changed == "bundle":
                        bundle.write_bytes(b"different bundle")

                with (patch.object(upgrade, "Cluster", return_value=cluster),
                      patch.object(upgrade, "interrupt_at_drain", side_effect=interrupt),
                      patch.object(upgrade.subprocess, "Popen") as deploy):
                    deploy.return_value.wait.return_value = 0
                    expected = "bundle changed" if changed == "bundle" else "SSO credential"
                    with self.assertRaisesRegex(RuntimeError, expected):
                        upgrade.run("uds", bundle, bundle, "core_base")
                    self.assertEqual(deploy.call_count, 0 if changed == "bundle" else 1)

    def test_a_replaced_watcher_does_not_count_as_handoff(self):
        with self.assertRaisesRegex(RuntimeError, "changed identity"):
            upgrade.interrupt_at_drain(
                ["sleep", "60"], {}, "original",
                lambda: {"metadata": {"uid": "replacement"}, "spec": {"replicas": 0}},
            )

    def test_transport_error_does_not_count_as_enforcement(self):
        failed_request = subprocess.CompletedProcess([], 1, "", "connection refused")
        with patch.object(upgrade.subprocess, "run", return_value=failed_request):
            with self.assertRaisesRegex(RuntimeError, "Expected"):
                upgrade.Cluster("uds").require_nodeport_denial('webhook "pepr-uds-core.pepr.dev"')


if __name__ == "__main__":
    unittest.main()
