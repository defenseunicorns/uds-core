/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

/** Remove only the protecting client's cookie while preserving application cookie pairs. */
export function stripHostSessionCookie(clientId: string): string {
  return `  -- Authservice v1.1.11 uses this exact cookie name when no Domain attribute is configured.
  -- Read every Cookie field before mutating the header map. Keep app pairs and field order.
  local cookies = {}
  local changed = false
  for index = 0, headers:getNumValues("cookie") - 1 do
    local field = headers:getAtIndex("cookie", index)
    local kept = {}
    local removed = false
    for pair in field:gmatch("[^;]+") do
      if pair:match("^%s*([^=;%s]+)%s*=") == ${JSON.stringify(`__Host-${clientId}-authservice-session-id-cookie`)} then
        removed = true
      else
        table.insert(kept, pair)
      end
    end
    changed = changed or removed
    if not removed then table.insert(cookies, field)
    elseif #kept > 0 then table.insert(cookies, table.concat(kept, ";")) end
  end
  if changed then
    headers:remove("cookie")
    if #cookies > 0 then headers:add("cookie", table.concat(cookies, "; ")) end
  end
`;
}
