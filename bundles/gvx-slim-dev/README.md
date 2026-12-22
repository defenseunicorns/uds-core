# Unified Defense Stack - gvx Slim Dev (UDS Core)

> [!WARNING]
> Experimental. This bundle runs the [k3d slim dev bundle](../k3d-slim-dev/README.md) on [uds-gvx](https://github.com/willswire/uds-gvx) instead of [uds-k3d](https://github.com/defenseunicorns/uds-k3d).

uds-gvx runs k3s in a [gvx](https://github.com/gfire-sigs/gvx) sandbox, a gVisor derivative that runs on macOS (Hypervisor.framework) and Linux without Docker. It provides the same dev stack as uds-k3d (MinIO, Local Path Provisioner, MetalLB, and NGINX on ports 80 and 443), so the rest of the bundle, Istio ambient included, is unchanged.

## Quick Start

```console
uds run slim-dev-gvx
```

This builds `rungvx` (see below), creates the Base and Identity packages and the bundle, and deploys it. The cluster is added to your kubeconfig as `gvx-uds`.

## rungvx

Istio ambient needs netstack fixes that released gvx doesn't have yet. They are in review upstream ([gVisor](https://github.com/gvisor/gvisor/pulls/willswire), [gvx](https://github.com/gfire-sigs/gvx/pulls/willswire)), and uds-gvx builds `rungvx` from a fork that carries them:

```console
uds run gvx:build-rungvx
```

It installs `rungvx` in `~/.local/bin`. See [uds-gvx's docs/RUNGVX.md](https://github.com/willswire/uds-gvx/blob/main/docs/RUNGVX.md) for the fixes and where they stand.

## Compatibility

| Host | Status |
| :--- | :--- |
| macOS, Apple Silicon | Tested with this bundle |
| Linux amd64 | uds-gvx is tested in its CI; this bundle is not yet |

uds-gvx's [compatibility notes](https://github.com/willswire/uds-gvx#compatibility) and [ports](https://github.com/willswire/uds-gvx/blob/main/docs/PORTS.md) apply.

## Differences from k3d Slim Dev

- The cluster package is `uds-gvx-dev`, so MinIO variables in a `uds-config.yaml` go under `uds-gvx-dev` instead of `uds-k3d-dev`. The other [overrides](../k3d-slim-dev/README.md#available-overrides) are the same.
- There is no checkpoint package yet. A restarted uds-gvx node does not come back with UDS Core ready, which the [checkpoint](../../packages/checkpoint-dev) approach depends on.
- To remove the cluster: `rungvx stop -n uds && rungvx volume rm uds-root uds-rancher`.
