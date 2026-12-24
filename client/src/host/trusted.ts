interface TrustedTypes {
  createPolicy(name: string, rules: { createScriptURL(address: string): string | null }): unknown;
}

const isOwn = (address: string) => new URL(address, location.href).origin === location.origin;

// With require-trusted-types-for a browser starts a worker only from an address that a policy let through.
(globalThis as { trustedTypes?: TrustedTypes }).trustedTypes?.createPolicy("default", {
  createScriptURL: (address) => (isOwn(address) ? address : null),
});
