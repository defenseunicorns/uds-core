// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	udsv1alpha1 "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	jsonpatch "gopkg.in/evanphx/json-patch.v4"
)

func TestPrepareWriterHandoffNormalizesStoredPackageStatus(t *testing.T) {
	const path = "/apis/uds.dev/v1alpha1"
	const statusPath = path + "/namespaces/app/packages/legacy/status"
	stored := []byte(`{
		"apiVersion":"uds.dev/v1alpha1","kind":"Package",
		"metadata":{"namespace":"app","name":"legacy","uid":"original","resourceVersion":"10",
			"deletionTimestamp":"2026-10-01T12:00:00Z","finalizers":["pepr.dev/finalizer"]},
		"spec":{"sso":[{"clientId":"a","enableAuthserviceSelector":{"app":"old"}},
			{"clientId":"a","enableAuthserviceSelector":{"app":"duplicate"}},{"clientId":"b"}]},
		"status":{"authserviceClients":["a","b","removed"],"ssoClients":["keep"]}
	}`)
	writes, drains := 0, 0
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == path+"/packages":
			if r.URL.Query().Get("limit") == "" {
				t.Error("unbounded Package list")
			}
			if r.URL.Query().Get("continue") == "" {
				io.WriteString(w, `{"metadata":{"continue":"next/page+"},"items":[
					{"status":{"authserviceClients":[{"clientId":"current"}]}},
					{},{"status":{"authserviceClients":[]}}]}`)
			} else {
				if r.URL.Query().Get("continue") != "next/page+" {
					t.Error("lost continuation token")
				}
				json.NewEncoder(w).Encode(object{"items": []json.RawMessage{stored}})
			}
		case r.Method == http.MethodPatch && r.URL.Path == statusPath:
			writes++
			raw, err := io.ReadAll(r.Body)
			if err != nil {
				t.Error(err)
				return
			}
			var operations []struct{ Op, Path string }
			if err := json.Unmarshal(raw, &operations); err != nil {
				t.Error(err)
				return
			}
			if len(operations) != 3 || operations[0].Op != "test" || operations[0].Path != "/metadata/uid" ||
				operations[1].Op != "test" || operations[1].Path != "/metadata/resourceVersion" ||
				operations[2].Op != "replace" || operations[2].Path != "/status/authserviceClients" {
				t.Errorf("unguarded or overly broad status patch: %s", raw)
				return
			}
			if writes == 1 {
				// Pepr or an administrator updates the spec after our first list.
				var pkg object
				if err := json.Unmarshal(stored, &pkg); err != nil {
					t.Error(err)
					return
				}
				meta(pkg)["resourceVersion"] = "11"
				entries := get(pkg, "spec", "sso").([]any)
				entries[0].(map[string]any)["enableAuthserviceSelector"] = object{"app": "live"}
				stored, err = json.Marshal(pkg)
				if err != nil {
					t.Error(err)
					return
				}
			}
			patch, err := jsonpatch.DecodePatch(raw)
			if err != nil {
				t.Error(err)
				return
			}
			updated, err := patch.Apply(stored)
			if err != nil {
				w.WriteHeader(http.StatusUnprocessableEntity)
				return
			}
			stored = updated
			w.Write(stored)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/namespaces/pepr-system":
			drains++
			http.NotFound(w, r)
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL)
			http.Error(w, "unexpected request", 500)
		}
	}))
	defer api.Close()
	c := cluster{ctx: context.Background(), http: api.Client(), server: api.URL}
	if err := c.prepareWriterHandoff(); err == nil || drains != 0 {
		t.Fatalf("handed off on stale data: err=%v, drains=%d", err, drains)
	}
	if err := c.prepareWriterHandoff(); err != nil {
		t.Fatal(err)
	}
	if err := c.prepareWriterHandoff(); err != nil {
		t.Fatal(err)
	}
	if writes != 2 || drains != 2 {
		t.Fatalf("writes=%d, drains=%d", writes, drains)
	}

	var pkg udsv1alpha1.UDSPackage
	if err := json.Unmarshal(stored, &pkg); err != nil {
		t.Fatal(err)
	}
	want := []udsv1alpha1.AuthserviceClient{
		{ClientID: "a", Selector: map[string]string{"app": "live"}},
		{ClientID: "b", Selector: map[string]string{}},
		{ClientID: "removed", Selector: map[string]string{}},
	}
	if !reflect.DeepEqual(pkg.Status.AuthserviceClients, want) || !reflect.DeepEqual(pkg.Status.SsoClients, []string{"keep"}) ||
		pkg.DeletionTimestamp == nil || pkg.UID != "original" || !reflect.DeepEqual(pkg.Finalizers, []string{"pepr.dev/finalizer"}) {
		t.Fatalf("lost stored Package state: %s", stored)
	}
}
