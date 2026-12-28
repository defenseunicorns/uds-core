// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package resources

import (
	"fmt"
	"strings"
	"testing"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
)

func TestHostSpecPreservesRawRuleValidation(t *testing.T) {
	const raw = `{"metadata":{"name":"tenant","namespace":"apps"},"spec":{
        "network":{"expose":[{"host":"app","service":"web","port":80,"selector":{"app":"web"}}]},
        "sso":[{"name":"Browser","clientId":"web","attributes":{"backchannel.logout.url":"https://app.uds.dev/signed-out"},
            "authservice":{"host":{"exposeHost":"app","excludedRoutes":[%s]}}}]
    }}`
	for _, tc := range []struct{ rule, want string }{
		{`{"name":"api","methods":["GET"],"path":{"prefix":"/api/"}}`, ""},
		{`{"name":"api","methods":["GET"],"path":{"prefix":"/api/"},"header":"unsupported"}`, "only support"},
		{`{"name":"api","methods":["GET"],"path":{"prefix":"/api/","other":"unknown"}}`, "exactly one"},
	} {
		object, err := Decode([]byte(fmt.Sprintf(raw, tc.rule)))
		if err != nil {
			t.Fatal(err)
		}
		calls := 0
		cfg := Config{Domain: "uds.dev", AdminDomain: "admin.uds.dev", CheckHostServices: func(pkg *api.UDSPackage) error {
			calls++
			if pkg.Namespace != "apps" {
				t.Fatal("wrong namespace", pkg.Namespace)
			}
			return nil
		}}
		message := ValidatePackage(object, nil, nil, cfg)
		if tc.want == "" {
			if message != "" || calls != 1 {
				t.Fatalf("generated callback or backchannel logout rejected: %s (%d lookups)", message, calls)
			}
			if message = ValidatePackage(object, object, nil, cfg); message != "" || calls != 1 {
				t.Fatalf("unchanged spec retriggered host resolution: %s (%d lookups)", message, calls)
			}
		} else if !strings.Contains(message, tc.want) || calls != 0 {
			t.Fatalf("raw validation %q: %s (%d lookups)", tc.rule, message, calls)
		}
	}
}
