# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

HACK = Path(__file__).resolve().parent
REPOSITORY = "ghcr.io/defenseunicorns/uds-core/controller"
DIGEST = {arch: "sha256:" + char * 64 for arch, char in (("amd64", "a"), ("arm64", "b"), ("index", "c"))}


class ReleaseArtifactsTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.build = self.root / "build/controller/upstream"
        self.bin = self.root / "bin"
        self.bin.mkdir()
        build_config = self.root / "src/go-controller/image-build.toml"
        build_config.parent.mkdir(parents=True)
        shutil.copyfile(HACK.parent / "image-build.toml", build_config)
        self.platforms = []
        for arch in ("amd64", "arm64"):
            arch_dir = self.build / arch
            arch_dir.mkdir(parents=True)
            (arch_dir / "published.ref").write_text(f"{REPOSITORY}@{DIGEST[arch]}")
            self.platforms.append({"platform": {"os": "linux", "architecture": arch}, "digest": DIGEST[arch]})
        self.registry_index = self.root / "registry-index.json"
        self.registry_index.write_text(json.dumps({"manifests": self.platforms}))
        self.env_file = self.root / "env"
        self.env = dict(os.environ, PATH=str(self.bin) + os.pathsep + os.environ["PATH"],
                        GITHUB_REPOSITORY="defenseunicorns/uds-core", GITHUB_REF="refs/tags/v1.2.3",
                        GITHUB_RUN_ID="17", GITHUB_WORKSPACE=str(self.root), GITHUB_ENV=str(self.env_file))
        self.stub("docker", f'''[[ "$1 $2 $3 $4 $5 $6" == "buildx imagetools create --tag {REPOSITORY}:1.2.3 --metadata-file" ]]
[[ "$8 $9" == "{REPOSITORY}@{DIGEST['amd64']} {REPOSITORY}@{DIGEST['arm64']}" ]]
echo '{{"containerimage.descriptor":{{"digest":"{DIGEST['index']}"}}}}' > "$7"''')
        self.stub("crane", f'''[[ "$1 $2" == "manifest {REPOSITORY}@{DIGEST['index']}" ]]
cat registry-index.json''')
        self.stub("cosign", '''[[ "${!#}" == *@sha256:* ]]
echo "$*" >> cosign.log''')
        self.stub("gh", '''[[ "$1 $2 $3 $4 $5 $6 $8" == "run download 17 --repo defenseunicorns/uds-core --name --dir" ]]
case "$7" in
  controller-index-upstream) cp build/controller/upstream/index.ref "$9/" ;;
  controller-transition-tools) mkdir -p "$9"; cp helpers/* "$9/" ;;
  *) exit 1 ;;
esac''')
        tools = self.root / "helpers"
        tools.mkdir()
        checksums = []
        for system in ["linux", "darwin"]:
            for arch in ["amd64", "arm64"]:
                name = f"core-transition-{system}-{arch}"
                (tools / name).write_text(name)
                checksums.append(f"{hashlib.sha256(name.encode()).hexdigest()}  {name}\n")
        (tools / "SHA256SUMS").write_text("".join(checksums))

    def stub(self, name, commands):
        path = self.bin / name
        path.write_text("#!/usr/bin/env bash\nset -euo pipefail\n" + commands + "\n")
        path.chmod(0o755)

    def execute(self, script, *args, succeed=True):
        result = subprocess.run(["bash", HACK / script, *args], cwd=self.root, env=self.env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, succeed, result.stdout + result.stderr)

    def test_exact_architectures_and_signed_index_reach_packaging(self):
        self.execute("publish-index.sh", "upstream", "1.2.3")
        ref = f"{REPOSITORY}@{DIGEST['index']}"
        self.assertEqual((self.build / "index.ref").read_text().strip(), ref)
        self.assertIn(f"sign --yes {ref}", (self.root / "cosign.log").read_text().splitlines())
        self.execute("use-release-artifacts.sh", "upstream")
        self.assertIn("CONTROLLER_IMAGE=" + ref, self.env_file.read_text().splitlines())
        self.assertIn("--certificate-identity ", (self.root / "cosign.log").read_text().splitlines()[-1])

    def test_incomplete_or_swapped_published_index_is_rejected(self):
        swapped = [dict(self.platforms[0], digest=DIGEST["arm64"]),
                   dict(self.platforms[1], digest=DIGEST["amd64"])]
        for entries in [self.platforms[:1], swapped]:
            self.registry_index.write_text(json.dumps({"manifests": entries}))
            self.execute("publish-index.sh", "upstream", "1.2.3", succeed=False)
            self.assertFalse((self.build / "index.ref").exists())

    def test_consumer_rejects_wrong_repo_mutable_tag_and_corrupt_helpers(self):
        for ref in [REPOSITORY + ":1.2.3", "example.org/other@" + DIGEST["index"]]:
            (self.build / "index.ref").write_text(ref)
            self.execute("use-release-artifacts.sh", "upstream", succeed=False)
        (self.build / "index.ref").write_text(REPOSITORY + "@" + DIGEST["index"])
        (self.root / "helpers/core-transition-linux-arm64").write_text("changed")
        self.execute("use-release-artifacts.sh", "upstream", succeed=False)
        self.assertFalse(self.env_file.exists())
