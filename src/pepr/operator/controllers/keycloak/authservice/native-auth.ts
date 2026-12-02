/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { Sso } from "../../../crd";

export type NativeAuthException = NonNullable<
  NonNullable<Sso["authservice"]>["nativeAuthExceptions"]
>[number];

/** Keep admission matching identical to the generated Lua predicates. */
export function matchesNativePath(path: NativeAuthException["path"], value: string): boolean {
  if (path.exact !== undefined) return value === path.exact;
  if (path.prefix !== undefined) return value.startsWith(path.prefix);
  if (path.suffix !== undefined) return value.endsWith(path.suffix);
  return path.contains !== undefined && value.includes(path.contains);
}

export function validateNativeAuthExceptions(
  rules: NativeAuthException[],
  callback: string,
): string | undefined {
  const names = new Set<string>();
  if (rules.length > 32) return "At most 32 nativeAuthExceptions are supported";
  for (const rule of rules) {
    if (Object.keys(rule).some(key => !["name", "methods", "path"].includes(key)))
      return "nativeAuthExceptions only support name, methods, and path; header conditions are not authentication";
    if (
      !rule.name ||
      names.has(rule.name) ||
      !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(rule.name) ||
      rule.name.length > 63
    )
      return "nativeAuthExceptions require unique DNS-label names";
    names.add(rule.name);
    if (
      !rule.methods?.length ||
      new Set(rule.methods).size !== rule.methods.length ||
      rule.methods.some(
        m => !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(m),
      )
    )
      return "nativeAuthExceptions require explicit, unique HTTP methods";
    const entries = Object.entries(rule.path ?? {});
    if (entries.length !== 1 || !["exact", "prefix", "suffix", "contains"].includes(entries[0][0]))
      return "nativeAuthExceptions.path requires exactly one of exact, prefix, suffix, or contains";
    const [kind, path] = entries[0];
    if (
      typeof path !== "string" ||
      path.length < 2 ||
      path.length > 512 ||
      /[^\x21-\x7e]/.test(path) ||
      (kind !== "contains" && !path.startsWith("/")) ||
      (kind === "contains" && (!path.includes("/") || !path.endsWith("/"))) ||
      /[%*?\\#;\s]|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(path) ||
      (kind === "prefix" && !path.endsWith("/"))
    )
      return "nativeAuthExceptions require literal paths without encodings, wildcards, ambiguous segments, or query parameters; exact/prefix/suffix paths must be absolute, and prefix/contains paths must end with /";
    if ([callback, "/logout"].some(value => matchesNativePath(rule.path, value)))
      return "nativeAuthExceptions must not cover the Authservice callback or /logout";
  }
}

/** Values are restricted to printable literals by admission. JSON quotes are valid Lua strings here. */
export function nativeClassifier(rules: NativeAuthException[], metadataKey: string): string {
  const tests = rules
    .map(rule => {
      const path = rule.path;
      const predicate = (value: string) =>
        path.exact !== undefined
          ? `${value} == ${JSON.stringify(path.exact)}`
          : path.prefix !== undefined
            ? `${value}:sub(1, ${path.prefix.length}) == ${JSON.stringify(path.prefix)}`
            : path.suffix !== undefined
              ? `${value}:sub(-${path.suffix.length}) == ${JSON.stringify(path.suffix)}`
              : `${value}:find(${JSON.stringify(path.contains)}, 1, true) ~= nil`;
      const methods = rule.methods.map(m => `method == ${JSON.stringify(m)}`).join(" or ");
      return `  if channel ~= "native" and (${methods}) and (${predicate("path")}) and (${predicate("decoded")}) then channel = "native"; rule = ${JSON.stringify(rule.name)} end`;
    })
    .join("\n");
  return `  local headers = handle:headers()
  local path = (headers:get(":path") or ""):match("^[^?]*")
  local method = headers:get(":method")
  local safeMethod = "OTHER"
  for _, known in ipairs({"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"}) do
    if method == known then safeMethod = known end
  end
  handle:streamInfo():dynamicMetadata():set("uds.host_auth", "method", safeMethod)
  -- Match both the wire path and its safe decoded form without rewriting application data.
  -- Encoded slashes in GitLab project IDs remain usable; traversal and double decoding do not.
  local ambiguous = false
  local decoded = path:gsub("%%(%x%x)", function(hex)
    local byte = tonumber(hex, 16)
    if byte <= 32 or byte == 127 or byte == 37 or byte == 46 or byte == 92 or byte == 59 or byte == 63 or byte == 35 then ambiguous = true end
    return string.char(byte)
  end)
  local index = 1
  while index <= #decoded do
    local lead = decoded:byte(index)
    local remaining = 0
    local minimum, maximum = 128, 191
    if lead >= 128 then
      if lead >= 194 and lead <= 223 then remaining = 1
      elseif lead >= 224 and lead <= 239 then
        remaining = 2
        if lead == 224 then minimum = 160 elseif lead == 237 then maximum = 159 end
      elseif lead >= 240 and lead <= 244 then
        remaining = 3
        if lead == 240 then minimum = 144 elseif lead == 244 then maximum = 143 end
      else ambiguous = true; break end
      if index + remaining > #decoded then ambiguous = true; break end
      local second = decoded:byte(index + 1)
      if second < minimum or second > maximum then ambiguous = true; break end
      for offset = 2, remaining do
        local continuation = decoded:byte(index + offset)
        if continuation < 128 or continuation > 191 then ambiguous = true end
      end
    end
    index = index + remaining + 1
  end
  if path:sub(1, 1) ~= "/" or decoded:find("%%") or decoded:find("\\\\") or decoded:find("//", 1, true) or decoded:find("#", 1, true) or decoded:find(";", 1, true) or decoded:find("[%c%s]") or decoded:match("/%.%.?/") or decoded:match("/%.%.?$") or ambiguous then
    handle:respond({[":status"] = "400"}, "Ambiguous request path")
    return
  end
  local channel = "browser"
  local rule = "browser"
${tests}
  handle:streamInfo():dynamicMetadata():set("envoy.filters.http.lua", ${JSON.stringify(metadataKey)}, channel)
`;
}
