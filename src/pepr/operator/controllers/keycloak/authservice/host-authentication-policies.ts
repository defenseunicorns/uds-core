/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { IstioRequestAuthentication } from "../../../crd";

export const machineHeader = "x-uds-machine-token";
export const browserHeader = "x-uds-authservice-token";

export function buildWorkloadAuthentication(
  issuer: string,
  clientId: string,
  forwardToken = false,
): NonNullable<IstioRequestAuthentication["spec"]> {
  return {
    jwtRules: [
      {
        issuer,
        jwksUri: `${issuer}/protocol/openid-connect/certs`,
        audiences: [clientId],
        fromHeaders: [{ name: browserHeader, prefix: "Bearer " }],
        forwardOriginalToken: forwardToken,
      },
    ],
  };
}
