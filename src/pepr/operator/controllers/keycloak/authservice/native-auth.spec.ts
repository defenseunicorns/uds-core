/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { MethodElement } from "../../../crd/generated/package-v1alpha1";
import { describe, expect, it } from "vitest";
import {
  matchesNativePath,
  NativeAuthException,
  validateNativeAuthExceptions,
} from "./native-auth";

const rule: NativeAuthException = {
  name: "git",
  methods: [MethodElement.Get],
  path: { suffix: "/info/refs" },
};
const check = (rules: NativeAuthException[]) =>
  validateNativeAuthExceptions(rules, "/authservice/callback");
describe("native authentication exception admission", () => {
  it("allows browser-only hosts and literal rules", () => {
    expect(check([])).toBeUndefined();
    expect(check([rule])).toBeUndefined();
    expect(check([{ ...rule, path: { contains: ".git/info/lfs/" } }])).toBeUndefined();
    expect(check([{ ...rule, path: { prefix: "/api/v4/" } }])).toBeUndefined();
  });
  it.each([
    {},
    { exact: "/api", prefix: "/api/" },
    { prefix: "/api" },
    { prefix: "/" },
    { suffix: "*" },
    { exact: "/api?x=1" },
    { exact: "/a%2fb" },
    { exact: "/a//b" },
    { exact: "/a/../b" },
    { exact: "/a;b" },
    { exact: "/authservice/callback" },
    { suffix: "/callback" },
    { prefix: "/authservice/" },
    { exact: "/logout" },
  ])("rejects unsafe or reserved paths %j", path => {
    expect(check([{ ...rule, path }])).toBeTypeOf("string");
  });
  it("rejects unknown conditions rather than silently broadening a rule", () => {
    expect(check([{ ...rule, headers: { Authorization: "*" } } as NativeAuthException])).toMatch(
      /only support/,
    );
  });
  it("requires complete, distinct rules and explicit methods", () => {
    expect(check([rule, rule])).toMatch(/unique/);
    expect(check([{ ...rule, methods: [] }])).toMatch(/methods/);
    expect(check([{ ...rule, methods: [MethodElement.Get, MethodElement.Get] }])).toMatch(
      /methods/,
    );
  });
  it("accepts more than 32 exceptions and literal paths longer than 512 characters", () => {
    expect(
      check(Array.from({ length: 64 }, (_, i) => ({ ...rule, name: `rule-${i}` }))),
    ).toBeUndefined();
    for (const kind of ["exact", "prefix", "suffix", "contains"] as const) {
      expect(check([{ ...rule, path: { [kind]: "/" + "a".repeat(1024) + "/" } }])).toBeUndefined();
    }
  });
  it("preserves segment boundaries and supports nested Git repositories", () => {
    expect(
      matchesNativePath(
        { contains: ".git/info/lfs/" },
        "/group/nested/repo.git/info/lfs/objects/batch",
      ),
    ).toBe(true);
    expect(matchesNativePath(rule.path, "/group/nested/repo.git/info/refs")).toBe(true);
    expect(matchesNativePath(rule.path, "/group/repo.git/info/refs/extra")).toBe(false);
    expect(matchesNativePath({ prefix: "/api/" }, "/api-admin/users")).toBe(false);
    expect(matchesNativePath({ exact: "/v2/" }, "/v2/private/manifests/latest")).toBe(false);
  });
});
