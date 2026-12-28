# CI testing

UDS Core has several types of CI testing that run on PRs, releases, and schedules. This document introduces the primary pipelines and the coverage they provide.

## Pipeline types

UDS Core runs pipelines for different validation goals. These pipelines vary by trigger, target cluster, and Core configuration.

- When: Tests run on all PRs, conditionally on PRs, or on a schedule.
- Where: Tests run on k3d, Kubernetes distributions, and sometimes cloud providers.
- What: Tests validate different UDS Core configurations.

For pre-merge testing across release windows, see [Test a UDS Core eval release](eval-releases.md).

All tests run before release on the release-please PR to validate Core before publishing. Since GitHub Actions opens release PRs, pipelines do not run automatically. Add a milestone to the release PR to start them.

On PRs opened by [Renovate](https://github.com/renovatebot/renovate), pipelines run after the renovate-readiness action/scripts determine the PR is ready and upstream and Unicorn images have aligned versions. You can also start CI manually by adding the `renovate-ready` label to the PR.

### Full Core install

This test validates an install of the `k3d-core-demo-next` bundle with UDS CLI Next. The demo bundle includes all functional layers and components in Core, so this test provides full application coverage.

CI creates the Next bundle artifact with `--unsigned` and deploys it with `--skip-signature-verification`. This keeps pull request validation independent of signing credentials. The publish task signs each upstream Next artifact with `uds bundle sign --keyless` through GitHub Actions OIDC immediately before it pushes the artifact to the registry.

When: On all PRs

Where: k3d

What: [Standard k3d Next bundle](../../bundles/k3d-standard-next/bundle.uds.hcl), all standard components enabled

### Full Core upgrade

This test deploys the latest release of the Legacy `k3d-core-demo` bundle, then upgrades to the `k3d-core-demo-next` bundle built from the PR branch with UDS CLI Next. This catches breaking changes across both UDS Core and the CLI Next functional-layer deployment path.

When: On all PRs

Where: k3d

What: Latest published [standard k3d Legacy bundle](../../bundles/k3d-standard/uds-bundle.yaml) upgraded to the PR branch [standard k3d Next bundle](../../bundles/k3d-standard-next/bundle.uds.hcl)

### Single layer

Single layer tests deploy an individual [functional layer](https://docs.defenseunicorns.com/core/concepts/platform/functional-layers/) of Core and any required dependency layers, such as `base` and `identity-authorization`. These tests provide fast feedback on layer-specific issues without waiting for the full Core tests. They also validate that layers work in isolation with only the documented dependencies.

When: Conditionally on PRs

Where: k3d

What: Individual [layer packages](https://github.com/defenseunicorns/uds-core/tree/main/packages)

### CLI matrix

The CLI matrix validates compatibility across UDS CLI versions and deployment modes. It covers Legacy bundle behavior while Legacy artifacts remain published, and it covers CLI Next install and upgrade behavior for the standard demo bundle.

The upgrade matrix currently covers these scenarios:

- **Legacy old-old**: Install the latest release with the minimum supported Legacy CLI, then upgrade to the current branch with the same Legacy CLI.
- **Legacy old-new**: Install the latest release with the minimum supported Legacy CLI, then upgrade to the current branch with the current CLI.
- **Legacy-to-Next**: Install the latest Legacy release with the minimum supported Legacy CLI, then upgrade to the current branch with the minimum supported CLI Next version.
- **Next min-to-Next latest**: Install the latest Next release with the minimum supported CLI Next version, then upgrade to the current branch with the current CLI.

The install matrix currently covers these scenarios:

- **Legacy install**: Fresh install of the current branch Legacy bundle with the minimum supported Legacy CLI.
- **Next install**: Fresh install of the current branch Next bundle with the minimum supported CLI Next version.

When: Nightly and on PRs that change `bundles/k3d-standard/**` or `bundles/k3d-standard-next/**`

Where: k3d

What: [Standard k3d Legacy bundle](../../bundles/k3d-standard/uds-bundle.yaml) and [standard k3d Next bundle](../../bundles/k3d-standard-next/bundle.uds.hcl), `upstream` flavor

### Production

Production testing mimics production-like setups by deploying Core on several Kubernetes distributions. These tests validate configurations with external cloud dependencies, HA setups, and multi-node clusters.

When: Scheduled (weekly)

Where: AKS, EKS, RKE2 (on AWS)

What: [Infrastructure specific bundles](https://github.com/defenseunicorns/uds-core/tree/main/.github/bundles), configured with external dependencies

### K0s

The [K0s workflow](../../.github/workflows/test-k0s.yaml) deploys Core on a single-node K0s cluster in Docker and runs the non-k3d validation and end-to-end tests. It tests one version, pinned by `DEFAULT_K0S_VERSION` in [the setup tasks](../../tasks/setup.yaml). Renovate updates this pin to the latest K0s release.

When: Nightly and on qualifying pull requests, including release pull requests when milestoned

Where: K0s in Docker

What: Standard Core with the development stack, across the `upstream` and `unicorn` flavors

Each flavor uploads a `k0s-node-logs-<flavor>` artifact with container state, K0s process logs, node pod logs, and available CLI logs. Collection runs before cleanup and does not require a working Kubernetes API. The separate `debug-log-k0s-<flavor>` artifact includes cluster diagnostics and test reports when their collection succeeds. Both artifacts have a 30-day retention period.

## Test types

Core pipelines include two types of testing. They provide faster feedback on some failures and options for local developer testing.

Upgrade tests first install a released Core baseline. The Legacy baseline deployment retries once only when that released Pepr webhook returns its known transport EOF. Policy denials, other fixture errors, and replacement-controller errors fail normally. Compatibility matrix cases finish independently, so a fixture failure does not cancel unrelated cases. Full Core install and values jobs have 60 minutes to build the controller, run the browser and API suites in both mesh modes, and complete cleanup. Individual functional layer installs have 30 minutes.

### Smoke tests

UDS Core maintains lightweight smoke tests for each application in the platform. These tests live under the `validate` task name in `src/<pkg>/tasks.yaml`. They typically check pod readiness, pod health, and basic endpoint behavior.

The `validate` tasks check Core's Go controller and admission deployment. Go unit and differential tests live under `src/go-controller/`. The existing Vitest API and Playwright browser suites exercise the default installed Core, including policy mutation, rejection, exemptions, and resource lifecycle. The isolated pinned reference suite preserves the original TypeScript assertions without adding Pepr to the production build.

### Functionality tests

UDS Core also maintains functionality tests, including end-to-end tests. These tests live under the `test/` directory, and individual package tests use file names under the subdirectories. UI tests use Playwright, and API or generic tests use Jest.
