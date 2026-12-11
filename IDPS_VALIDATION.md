# IDPS Validation

This validates the opt-in response path that converts critical Falco findings into Kubernetes
PolicyReports and quarantines matching application ingress with HTTP 503 responses.

The response could later expand to apply deny-all ingress and egress NetworkPolicies across the
affected namespace.

## Deploy

```bash
uds run slim-dev

uds zarf dev deploy src/falco \
  --flavor upstream \
  --components '*'
```

## Enable Keycloak IDPS

```bash
k edit packages -n keycloak keycloak
```

Add `idps` at the Package `spec` level. The existing Keycloak exposes already select the
`app.kubernetes.io/name: keycloak` Pods.

```yaml
spec:
  idps:
    enabled: true
```

Confirm the Package reports `status.idps.enabled: true` before continuing:

```bash
k get packages -n keycloak keycloak -o yaml
```

## Validate Quarantine

Confirm ingress is initially available:

```bash
curl -sk -o /dev/null -w "%{http_code}\n" https://sso.uds.dev/realms/uds
```

Expected status: `200`.

Trigger a critical Falco event:

```bash
uds zarf tools kubectl exec -n keycloak keycloak-0 -c keycloak -- \
  bash -c 'rm -f /tmp/payload; cp /bin/bash /tmp/payload && chmod 755 /tmp/payload && /tmp/payload -c "echo executed"'
```

Wait for `status.idps.quarantines` to contain an entry with `state: Quarantined`:

```bash
k get packages -n keycloak keycloak -o yaml
```

Expected status shape:

```yaml
status:
  idps:
    enabled: true
    quarantines:
      - event:
          pod: keycloak-0
          priority: critical
        selector:
          app.kubernetes.io/name: keycloak
        state: Quarantined
```

Confirm ingress is blocked:

```bash
curl -sk -o /dev/null -w "%{http_code}\n" https://sso.uds.dev/realms/uds
```

Expected status: `503`.
