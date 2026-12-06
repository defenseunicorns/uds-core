# Go controller candidate

The candidate pairs a client-go reconciliation leader with replicated admission webhooks. Stock Core packages still install Pepr. Exercise this chart in a disposable cluster before the coordinated writer handoff.

Run the controller checks from this module with the repository toolchain:

```sh
go test -race ./...
go vet ./...
bash hack/update-codegen.sh
```

The native admission workflow tests CEL decisions against a live API server, including edits and revocations of real Exemptions. The controller workflow builds upstream and Unicorn images on amd64 and arm64 and exercises webhook repair, serving trust, and Helm upgrades. The installer helper and generated admission contract are tested together before they enter the Core packages.
