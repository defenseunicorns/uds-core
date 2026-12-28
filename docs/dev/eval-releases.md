# Test a UDS Core eval release

Use an eval to test a change before it merges, even if the test spans several Core releases. Each iteration pins one commit and provides the Unicorn standard package, all functional layers, and a slim-dev checkpoint for amd64 and arm64. The [eval workflow](../../.github/workflows/eval.yaml) uses distinct `eval-` tags in the internal Unicorn snapshot repository on GitHub Container Registry (GHCR). Stable releases, regular snapshot tags, and `latest` stay unchanged.

## Test a checkpoint locally

Install the [Core development tools](../../mise.toml) and Docker. Sign in to GHCR with an account that can read Unicorn snapshots. Wait for the **Publish a Unicorn eval** run to succeed. Find the checkpoint digest in its summary and set the version to the Git tag without the leading `v`.

> [!WARNING]
> Restoring the checkpoint deletes the local `uds` k3d cluster and its volumes. Use a disposable development machine or cluster. The checkpoint contains development credentials and licensed images. Keep it within the enterprise.

```bash
version=1.20.0-eval.go-operator.3
repo=ghcr.io/defenseunicorns/packages/private/uds/snapshots/core
signer="https://github.com/defenseunicorns/uds-core/.github/workflows/eval.yaml@refs/tags/v$version"
digest=$(uds zarf tools registry digest "${repo}:eval-k3d-core-slim-dev-$version-unicorn")
echo "$digest"
```

Compare the digest with the run summary. If they match, restore the checkpoint. Zarf selects your architecture and verifies the signature before deployment.

```bash
uds zarf package deploy "oci://$repo@$digest" \
  --verify=always --certificate-identity "$signer" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com --confirm
kubectl get nodes
```

Check that the node reports `Ready`. Run your application's normal install and acceptance tests. To return to stable, recreate the disposable cluster with your usual setup.

## Test an upgrade

Use a separate test environment with the current stable release. Save its package pins and take a backup. Find the package tags you need, such as `eval-core-base-$version-unicorn` or `eval-core-$version-unicorn`. Pin each package to its digest from the same run summary. Use the exact eval signer and issuer above for those pins only. Keep the stable verification rules intact.

Run your upgrade and application tests. Record the source commit, digests, architecture, and results with the change. Rehearse recovery from the backup before expanding the rollout. A fresh checkpoint cannot validate a migration.

## Publish an iteration

The workflow checks that the existing Unicorn snapshot repository has **Internal** visibility before building and before publishing. The same enterprise readers can pull evals and snapshots. The workflow never creates a package repository or changes access.

You need permission to create protected `v*` tags. Review the exact commit, including its workflows, and confirm its [CI checks](ci-testing.md) passed. The commit must include the eval workflow. Set `reviewed_commit` to its full commit SHA. Use the Core version in that commit's `.release-please-manifest.json`, a short track name, and an increasing iteration number.

```bash
tag=v1.20.0-eval.go-operator.3
git tag -s "$tag" "$reviewed_commit" -m "Evaluate the Go operator"
git push origin "refs/tags/$tag"
```

Both native runners build the packages, restore the checkpoint, and run the slim-dev tests. The workflow signs and verifies each package and stages it under a unique run tag. Only after both jobs succeed does it assemble and publish the two-architecture indexes under `eval-<package>-<version>-unicorn`.

If a transient error interrupts publication, rerun the failed jobs. The workflow accepts an existing tag only when its digest matches. For a code change, cut a new iteration and repeat the tests. Merge through the normal review process and publish a stable release through the regular release workflow.
