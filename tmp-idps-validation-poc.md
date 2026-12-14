# IDPS quarantine POC validation

This validates critical Falco event quarantine and explicit recovery for a UDS `Package`.

## Containment boundaries

Quarantine limits new network transports. It does not guarantee immediate termination of
established TCP connections or ambient HBONE tunnels. A compromised Pod may continue HTTP egress
over an existing connection after the policies converge.

> [!IMPORTANT]
> Quarantine removes every `NetworkPolicy` in the namespace except the `Package` default-deny
> policy and rejects new policies that add ingress or egress access. Reapply independently managed
> policies from their source after recovery begins.

The PoC applies the following containment and recovery behavior:

- Package HTTP routes return `503` during quarantine.
- `NetworkPolicy` blocks ingress and egress that requires a new network transport after the network
  provider applies the change.
- The UDS egress gateway, or the ambient egress waypoint, is the default mesh-layer containment
  option for external egress already routed through it. A deny policy there can block subsequent
  requests over existing transports, but it cannot cover direct or bypass traffic. This PoC leaves
  egress `AuthorizationPolicy` resources unchanged and relies on `NetworkPolicy` for those paths.
- Restarting a shared egress proxy or node-level ztunnel could terminate existing connections, but
  would also disrupt unrelated workloads.
- The affected Pod remains available for live triage while quarantined. Loki retains Pod logs, but
  responders must validate persistent files and other forensic evidence out of band.
- Recovery deletes affected Pods, restores package networking after they exit, and restores HTTP
  routes after controller-owned replacements become ready. Standalone and terminal Pods do not
  require replacements.

## Deploy

Deploy slim-dev and Falco:

```bash
uds run slim-dev

uds zarf dev deploy src/falco \
  --flavor upstream
```

## Enable IDPS

Edit the Keycloak `Package`:

```bash
uds zarf tools kubectl edit packages -n keycloak keycloak
```

Add the following field under `spec`:

```yaml title="Package"
spec:
  idps:
    enabled: true
```

Confirm `status.idps.enabled` is `true`:

```bash
uds zarf tools kubectl get packages -n keycloak keycloak -o yaml
```

## Trigger quarantine

Confirm ingress initially returns `200`:

```bash
curl -sk -o /dev/null -w "%{http_code}\n" https://sso.uds.dev/realms/uds
```

Trigger a critical Falco event:

```bash
uds zarf tools kubectl exec -n keycloak keycloak-0 -c keycloak -- \
  bash -c 'rm -f /tmp/payload; \
    cp /bin/bash /tmp/payload && \
    chmod 755 /tmp/payload && \
    /tmp/payload -c "echo executed"'
```

Wait for `status.idps.quarantines[].state: Quarantined` before testing ingress:

```bash
uds zarf tools kubectl get packages -n keycloak keycloak -o yaml
```

Confirm ingress returns `503` and only the package-managed default-deny `NetworkPolicy` remains:

```bash
curl -sk -o /dev/null -w "%{http_code}\n" https://sso.uds.dev/realms/uds
uds zarf tools kubectl get networkpolicies -n keycloak
```

## Recover

Optionally record the current Pod UID to confirm recovery replaces it, then request recovery:

```bash
uds zarf tools kubectl get pod -n keycloak keycloak-0 -o jsonpath='{.metadata.uid}{"\n"}'
uds zarf tools kubectl annotate package -n keycloak keycloak \
  uds.dev/idps-recover=requested --overwrite
```

Wait for a new Pod UID and `status.idps.quarantines[].state: Acknowledged`:

```bash
uds zarf tools kubectl get pod -n keycloak keycloak-0 -o jsonpath='{.metadata.uid}{"\n"}'
uds zarf tools kubectl get packages -n keycloak keycloak -o yaml
```

Confirm ingress returns `200` and package-managed allow NetworkPolicies are restored:

```bash
curl -sk -o /dev/null -w "%{http_code}\n" https://sso.uds.dev/realms/uds
uds zarf tools kubectl get networkpolicies -n keycloak -l uds/package=keycloak
```
