/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";

/** Disposable identity for testing each verifier independently of Keycloak. */
export function createJwtTestIdentity(issuer: string, clientId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = randomUUID();
  const jwks = JSON.stringify({
    keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
  });
  const token = (changes: Record<string, unknown> = {}, unsigned = false) => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input =
      encode({ alg: unsigned ? "none" : "RS256", kid }) +
      "." +
      encode({
        iss: issuer,
        aud: clientId,
        azp: clientId,
        exp: Math.floor(Date.now() / 1000) + 300,
        ...changes,
      });
    return (
      input +
      "." +
      (unsigned ? "" : sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url"))
    );
  };
  return { jwks, token };
}
