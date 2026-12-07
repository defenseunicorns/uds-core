#!/usr/bin/env python3
# Copyright 2026 Defense Unicorns
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
"""Generate Go wire types from the v1alpha1 schemas in the installed CRD chart."""

import json
from pathlib import Path
import re
import subprocess


MODULE = Path(__file__).resolve().parents[1]
CHART = MODULE.parent / "pepr/uds-cluster-crds/templates"
API = MODULE / "api/uds/v1alpha1"

# Most Go identifiers are just the exported JSON field. These names distinguish
# different objects called "match", or share a type for equivalent Istio fields.
TYPE_NAMES = {
    "UDSPackage.status": "PackageStatus",
    "PackageStatus.authserviceClients": "AuthserviceClient",
    "PackageStatus.conditions": "Condition",
    "PackageStatus.meshMode": "Mode",
    "Condition.status": "StatusEnum",
    "Expose.protocol": "ExposeProtocol",
    "Expose.match": "ExposeMatch",
    "AdvancedHTTP.match": "AdvancedHTTPMatch",
    "CorsPolicy.allowOrigins": "AllowOrigin",
    "Headers.request": "HeaderOp",
    "Headers.response": "HeaderOp",
    "Monitor.kind": "MonitorKind",
    "Sso.protocolMappers": "ProtocolMapper",
    "ClusterConfigStatus.phase": "ConfigPhase",
}
for parent in ("AdvancedHTTPMatch", "ExposeMatch"):
    for field in ("uri", "queryParams", "method"):
        TYPE_NAMES[f"{parent}.{field}"] = "StringMatch"

FIELD_NAMES = {
    "caBundle": "CABundle", "ignoreUriCase": "IgnoreURICase",
    "uri": "URI", "uriRegexRewrite": "URIRegexRewrite", "remoteCidr": "RemoteCIDR",
    "clientId": "ClientID", "baseUrl": "BaseURL", "adminUrl": "AdminURL", "rootUrl": "RootURL",
}


def exported(key):
    return FIELD_NAMES.get(key, key[:1].upper() + key[1:])


def enum_constant(type_name, value):
    # Prefix names where two CRD enums have overlapping wire values.
    prefix = {
        "ExposeProtocol": "Expose", "Phase": "Phase", "ConfigPhase": "ConfigPhase",
        "StatusEnum": "Condition",
    }.get(type_name, "")
    if type_name == "RemoteProtocol" and value in ("TCP", "UDP"):
        prefix = type_name
    if value.isupper() and type_name != "RemoteProtocol" and type_name != "ExposeProtocol":
        value = value.lower()
    return prefix + "".join(exported(word) for word in re.findall(r"[A-Za-z0-9]+", value))


class Declarations:
    def __init__(self):
        self.types = {}

    def declare(self, name, body):
        if name in self.types and self.types[name] != body:
            raise ValueError(f"Two CRD fields need different Go types named {name}")
        self.types[name] = body
        return name

    def go_type(self, schema, name):
        kind = schema["type"]
        if kind == "array":
            return "[]" + self.go_type(schema["items"], name)
        if kind == "object":
            if "properties" in schema and not schema.get("additionalProperties"):
                fields = [self.field(name, key, node, key in schema.get("required", []))
                          for key, node in schema["properties"].items()]
                return self.declare(name, "struct {\n" + "\n".join(fields) + "\n}")
            if "properties" not in schema and isinstance(schema.get("additionalProperties"), dict):
                return "map[string]" + self.go_type(schema["additionalProperties"], name)
            raise ValueError(f"Unsupported object shape for {name}")
        if schema.get("nullable"):
            return {"boolean": "NullableBool", "integer": "NullableInt64"}[kind]
        if kind == "string" and "enum" in schema:
            values = [f"{enum_constant(name, v)} {name} = {json.dumps(v)}"
                      for v in sorted(schema["enum"])]
            return self.declare(name, "string\n\nconst (\n" + "\n".join(values) + "\n)")
        # Keep date-time strings as written by Pepr, including fractional seconds.
        if kind == "integer" and schema.get("format") == "int32":
            return "int32"
        return {"string": "string", "number": "float64", "integer": "int64", "boolean": "bool"}[kind]

    def field(self, parent, key, schema, required):
        default = exported(key)
        if parent in ("ClusterConfig", "ClusterConfigSpec"):
            default = "ClusterConfig" + default
        name = TYPE_NAMES.get(f"{parent}.{key}", default)
        field_type = self.go_type(schema, name)
        tag = key
        if not required:
            if schema.get("nullable") or field_type.startswith(("[]", "map[")):
                tag += ",omitzero"
            else:
                field_type = "*" + field_type
                tag += ",omitempty"
        return f'{exported(key)} {field_type} `json:"{tag}"`'


def generate(plural, kind, scope, go_name, filename):
    crd = json.loads(subprocess.check_output([
        "uds", "zarf", "tools", "yq", "-o=json", ".", CHART / f"{plural}.uds.dev.yaml",
    ]))["spec"]
    version, = [v for v in crd["versions"] if v["name"] == "v1alpha1" and v["served"]]
    schema = version["schema"]["openAPIV3Schema"]
    names = crd["names"]
    if (crd["group"], crd["scope"], names["plural"], names["kind"], names["listKind"]) != (
        "uds.dev", scope, plural, kind, kind + "List",
    ):
        raise ValueError(f"Review scheme registration for {plural}: the installed API identity changed")
    declarations = Declarations()
    root_fields = [
        'metav1.TypeMeta `json:",inline"`', 'metav1.ObjectMeta `json:"metadata,omitempty"`',
    ]
    for key, node in schema["properties"].items():
        if key != "metadata":
            root_fields.append(declarations.field(go_name, key, node, key in schema.get("required", [])))

    marker = "// +k8s:deepcopy-gen:interfaces=k8s.io/apimachinery/pkg/runtime.Object"
    client_markers = "// +genclient\n// +resourceName=" + plural + "\n"
    if scope == "Cluster":
        client_markers += "// +genclient:nonNamespaced\n"
    source = [
        (MODULE / "hack/boilerplate.go.txt").read_text().rstrip(),
        "// Code generated from " + plural + ".uds.dev.yaml. DO NOT EDIT.",
        'package v1alpha1\n\nimport metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"',
        f'// {go_name} represents {crd["group"]}/{version["name"]}, Kind={names["kind"]}.\n'
        + client_markers + marker + f"\ntype {go_name} struct {{\n" + "\n".join(root_fields) + "\n}",
        marker + f"\ntype {go_name}List struct {{\n"
        + 'metav1.TypeMeta `json:",inline"`\nmetav1.ListMeta `json:"metadata,omitempty"`\n'
        + f'Items []{go_name} `json:"items"`\n}}',
    ]
    source.extend(f"type {name} {body}" for name, body in declarations.types.items())
    (API / filename).write_text("\n\n".join(source) + "\n")


if __name__ == "__main__":
    generate("packages", "Package", "Namespaced", "UDSPackage", "package.go")
    generate("clusterconfig", "ClusterConfig", "Cluster", "ClusterConfig", "clusterconfig.go")
