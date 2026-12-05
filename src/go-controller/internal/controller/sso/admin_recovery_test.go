// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package sso

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const adminClientList = `[{"id":"uuid","clientId":"app"}]`

func adminResponse(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}
}

func installAdminTransport(t *testing.T, transport roundTripFunc) {
	t.Helper()
	previousHTTP, previousGetter := managementHTTPClient, operatorSecretGetter
	t.Cleanup(func() {
		managementHTTPClient, operatorSecretGetter = previousHTTP, previousGetter
		InvalidateToken()
	})
	tokenMu.Lock()
	cachedToken, tokenExpiry = "old", time.Now().Add(time.Hour)
	tokenMu.Unlock()
	operatorSecretGetter = func(context.Context) (string, error) { return "fixture", nil }
	managementHTTPClient = &http.Client{Transport: transport}
}

func TestAdminRequestRetriesRejectedCredentials(t *testing.T) {
	client := Client{ClientID: "app", ID: "uuid"}
	for _, tc := range []struct {
		method  string
		status  int
		success int
		run     func(context.Context) error
	}{
		{http.MethodGet, 401, 200, func(ctx context.Context) error { _, err := getKeycloakClient(ctx, "app"); return err }},
		{http.MethodPost, 403, 201, func(ctx context.Context) error { _, err := createKeycloakClient(ctx, client); return err }},
		{http.MethodPut, 401, 204, func(ctx context.Context) error { return updateKeycloakClient(ctx, client) }},
		{http.MethodDelete, 403, 204, func(ctx context.Context) error { return deleteKeycloakClient(ctx, "app") }},
	} {
		t.Run(tc.method, func(t *testing.T) {
			var credentials, bodies []string
			var refreshes int
			installAdminTransport(t, func(r *http.Request) (*http.Response, error) {
				if strings.HasSuffix(r.URL.Path, "/token") {
					refreshes++
					return adminResponse(200, `{"access_token":"new","expires_in":3600}`), nil
				}
				if r.Method != tc.method {
					// Create refetches the new client, and delete first looks up its UUID.
					if r.Method != http.MethodGet {
						t.Fatalf("unexpected method %s", r.Method)
					}
					return adminResponse(200, adminClientList), nil
				}
				credentials = append(credentials, r.Header.Get("Authorization"))
				if r.Body != nil {
					body, err := io.ReadAll(r.Body)
					if err != nil {
						t.Fatal(err)
					}
					bodies = append(bodies, string(body))
					r.Body.Close()
				}
				if len(credentials) == 1 {
					return adminResponse(tc.status, ""), nil
				}
				return adminResponse(tc.success, adminClientList), nil
			})
			if err := tc.run(t.Context()); err != nil {
				t.Fatal(err)
			}
			if refreshes != 1 || !slices.Equal(credentials, []string{"Bearer old", "Bearer new"}) {
				t.Fatalf("refreshes=%d, credentials=%v", refreshes, credentials)
			}
			if tc.method == http.MethodPost || tc.method == http.MethodPut {
				if len(bodies) != 2 || bodies[0] == "" || bodies[1] != bodies[0] {
					t.Fatalf("mutation body changed across attempts: %q", bodies)
				}
			}
		})
	}
}

func TestAdminRequestFailureBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name       string
		status     int
		tokenCode  int
		wantAdmin  int
		wantTokens int
		wantCache  string
		wantError  bool
	}{
		{"repeated rejection", 403, 200, 2, 1, "", true},
		{"renewal failure", 401, 500, 1, 1, "", true},
		{"server failure", 500, 200, 1, 0, "old", true},
		{"missing client", 404, 200, 1, 0, "old", false},
		{"transport failure", 0, 200, 1, 0, "old", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var adminCalls, tokenCalls int
			installAdminTransport(t, func(r *http.Request) (*http.Response, error) {
				if strings.HasSuffix(r.URL.Path, "/token") {
					tokenCalls++
					return adminResponse(tc.tokenCode, `{"access_token":"new","expires_in":3600}`), nil
				}
				adminCalls++
				if tc.status == 0 {
					return nil, io.ErrUnexpectedEOF
				}
				return adminResponse(tc.status, ""), nil
			})
			_, err := getKeycloakClient(t.Context(), "app")
			if (err != nil) != tc.wantError || adminCalls != tc.wantAdmin || tokenCalls != tc.wantTokens || cachedToken != tc.wantCache {
				t.Fatalf("error=%v, admin requests=%d, renewals=%d, cached token=%q", err, adminCalls, tokenCalls, cachedToken)
			}
		})
	}
}

func TestAdminRequestUsesRenewedLookupTokenForMutation(t *testing.T) {
	for _, method := range []string{http.MethodPut, http.MethodDelete} {
		t.Run(method, func(t *testing.T) {
			var writes []string
			installAdminTransport(t, func(r *http.Request) (*http.Response, error) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/token"):
					return adminResponse(200, `{"access_token":"new","expires_in":3600}`), nil
				case r.Method == http.MethodGet && r.Header.Get("Authorization") == "Bearer old":
					return adminResponse(401, ""), nil
				case r.Method == http.MethodGet:
					return adminResponse(200, adminClientList), nil
				case r.Method == method:
					writes = append(writes, r.Header.Get("Authorization"))
					return adminResponse(204, ""), nil
				default:
					return nil, fmt.Errorf("unexpected method %s", r.Method)
				}
			})
			var err error
			if method == http.MethodPut {
				_, err = syncClient(t.Context(), Client{ClientID: "app", Name: "updated"})
			} else {
				err = deleteKeycloakClient(t.Context(), "app")
			}
			if err != nil || !slices.Equal(writes, []string{"Bearer new"}) {
				t.Fatalf("mutation used credentials %v, error=%v", writes, err)
			}
		})
	}
}

func TestAdminRequestLateRejectionPreservesRenewedToken(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	started, release := make(chan struct{}), make(chan struct{})
	var stale, refreshes atomic.Int32
	installAdminTransport(t, func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "/token") {
			token := fmt.Sprintf("renewed-%d", refreshes.Add(1))
			return adminResponse(200, fmt.Sprintf(`{"access_token":%q,"expires_in":3600}`, token)), nil
		}
		if r.Header.Get("Authorization") == "Bearer old" {
			if stale.Add(1) == 1 {
				close(started)
				select {
				case <-release:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return adminResponse(401, ""), nil
		}
		return adminResponse(200, adminClientList), nil
	})
	done := make(chan error, 1)
	go func() {
		_, err := getKeycloakClient(ctx, "app")
		done <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	_, freshErr := getKeycloakClient(ctx, "app")
	close(release)
	lateErr := <-done
	if freshErr != nil || lateErr != nil || refreshes.Load() != 1 || cachedToken != "renewed-1" {
		t.Fatalf("requests returned %v, %v, with %d renewals and cached token %q", freshErr, lateErr, refreshes.Load(), cachedToken)
	}
}
