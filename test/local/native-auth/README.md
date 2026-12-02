# Local native authentication reproduction

Branch `chance/core783-native-auth` implements native-auth exceptions for CORE-783 on main. The original PoC remains separately preserved on `chance/core783-native-auth-local`. See [the validation report](REPORT.md) for results and remaining release checks. The app reproduction uses the disposable `core783-clone` k3d cluster on Colima. Packaged Core validation uses a separate `core783-packaged` cluster on host ports 8080/8443, with kubeconfig `build/native-auth/packaged-kubeconfig`. It does not require a Core machine token or a credential helper. All credentials are synthetic and belong to this cluster.

The reusable integration suite is `test/vitest/integration-native-auth.spec.ts`. It creates independent Sidecar and Ambient Packages and removes them after testing. Its HTTP test app has a real readiness probe; the Core enforcement probe alone does not prove that an app has started listening.

Use Bash with Node and kubectl available, from the repository root:

```bash
source test/local/native-auth/env.sh
NODE_EXTRA_CA_CERTS="$PWD/build/native-auth/gateway-ca.pem" \
  NATIVE_AUTH_TEST_IMAGE=docker.io/kong/httpbin:0.2.3 \
  NO_PROXY='*' \
  ./node_modules/.bin/vitest run --config build/native-auth/integration.config.mjs
```

`CORE783_KUBECONFIG` can point to a relocated kubeconfig. The wrapper requires context `k3d-core783-clone`. Omit `NATIVE_AUTH_TEST_IMAGE` in a normal Core test cluster to use the fixture's Zarf image/pull-secret setup. `NATIVE_AUTH_KEEP_FIXTURES=true` retains fixtures and skips the destructive withdrawal test for diagnosis; a retained run does not count as a full suite pass.

The original PoC worktree's ignored `build/native-auth` directory contains the live app provisioning scripts, protocol checks, result JSON, CA certificate, and dependencies used for the original run. The main-based worktree keeps its validation output and copied test configuration in its own `build/native-auth`. Those scripts pin their kubeconfig and Docker context in `local_env.py`; they assume this specific reproduction and are not a general cluster installer. Setup scripts can restart apps backed by emptyDir, so do not rerun them over the live fixtures. The validation report names the safe repeatable checks and their evidence files.

App fixtures:

| Namespace               | App                                              | Mesh    |
| ----------------------- | ------------------------------------------------ | ------- |
| `core783-clone-sidecar` | Private Git HTTP backend                         | Sidecar |
| `core783-clone-ambient` | Private Git HTTP backend                         | Ambient |
| `core783-gitlab`        | GitLab CE, native OIDC and Git/LFS/API/Runner    | Sidecar |
| `core783-registry`      | GitLab OCI Registry with GitLab token realm      | Ambient |
| `core783-artifactory`   | Artifactory OSS native API and Generic artifacts | Ambient |

The Runner and isolated Docker daemon are named `core783-native-runner` and `core783-native-dind`. The latter uses a private Unix socket and stores its login separately from host Docker. The cluster and containers remain running for inspection. To remove this reproduction, run:

```bash
bash test/local/native-auth/cleanup.sh
```

Cleanup removes only those two containers and the two named disposable clusters. It leaves downloaded images and local evidence files in place.

For the packaged cluster, use its kubeconfig directly, verify context `k3d-core783-packaged`, and set `NATIVE_AUTH_GATEWAY_PORT=8443` with the integration command above. This forwards local test connections to port 8443 while retaining the public authority and callback URLs. The `env.sh` wrapper intentionally accepts only the app reproduction context.
