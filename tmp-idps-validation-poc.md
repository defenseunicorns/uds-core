# IDPS quarantine POC validation

This validates critical Falco event quarantine and explicit recovery for a UDS `Package`.

> [!IMPORTANT]
> Quarantine removes every `NetworkPolicy` in the namespace except the `Package` default-deny
> policy and rejects new policies that add ingress or egress access. Reapply independently managed
> policies from their source after recovery begins.

Quarantine leaves AuthorizationPolicies unchanged. Existing connections may remain open depending
on the network plugin. Recovery restores package networking after affected Pods exit and restores
HTTP routes after controller-owned replacements are ready. Standalone and terminal Pods do not
require replacements.

## Deploy

Deploy slim-dev and Falco:

```bash
uds run slim-dev

uds zarf dev deploy src/falco \
  --flavor upstream \
  --components '*'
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

Record the current Pod UID, then request recovery:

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
