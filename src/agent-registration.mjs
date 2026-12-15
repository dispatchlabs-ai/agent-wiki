import { WikiError } from "./errors.mjs";

// Shared by the browser, CLI and server. Never forward a private profile,
// definition or arbitrary properties from the selected file.
export function publicRegistration(value, agent) {
  const { version, agent: id, key, publicKey, scope, expiresAt } = value || {};
  const invalid = () => {
    throw new WikiError(
      "INVALID_REGISTRATION",
      "Choose the .public.json registration for this agent, with an explicit scope and expiry or until revoked.",
      400,
    );
  };
  if (
    version !== 1 ||
    !agent ||
    id !== agent ||
    typeof key !== "string" ||
    !/^[a-zA-Z0-9._-]{1,100}$/.test(key) ||
    Object.keys(value).some(
      (f) =>
        ![
          "version",
          "agent",
          "key",
          "publicKey",
          "scope",
          "expiresAt",
          "definition",
          "name",
        ].includes(f),
    ) ||
    !publicKey ||
    Object.keys(publicKey).some(
      (k) => !["kty", "alg", "n", "e", "kid"].includes(k),
    ) ||
    publicKey.kty !== "RSA" ||
    publicKey.alg !== "RS256" ||
    publicKey.e !== "AQAB" ||
    (publicKey.kid !== undefined && publicKey.kid !== key) ||
    typeof publicKey.n !== "string" ||
    !/^[A-Za-z0-9_-]{342,1366}$/.test(publicKey.n) ||
    !Array.isArray(scope) ||
    scope.length !== 1 ||
    scope[0]?.space !== "default" ||
    !Array.isArray(scope[0].actions) ||
    !scope[0].actions.includes("read") ||
    scope[0].actions.some(
      (action) => !["read", "write", "trace"].includes(action),
    ) ||
    (expiresAt !== null &&
      (typeof expiresAt !== "string" ||
        !Number.isFinite(Date.parse(expiresAt))))
  )
    invalid();
  return {
    version,
    agent,
    key,
    publicKey,
    scope: [
      { space: "default", actions: [...new Set(scope[0].actions)].sort() },
    ],
    expiresAt,
  };
}

// RFC 7638 canonical members for an RSA key.
export function thumbprintInput({ e, kty, n }) {
  return JSON.stringify({ e, kty, n });
}
