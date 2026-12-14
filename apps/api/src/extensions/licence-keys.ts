/**
 * Public keys that sign the licences of the private modules, by key id (the licence's "kid").
 *
 * Only PUBLIC keys belong here. The matching private keys are generated and kept offline by the publisher
 * (see the module's tools/navirack-licence.mjs and README: "Where to keep the private key"); they are never stored in a
 * repository, an image or a server running Navirack. Rotating: add the new key id here, sign new licences with it,
 * remove the old id once every licence signed with it has expired.
 *
 * Tests never use these keys: they generate a throwaway key pair and pass it to buildApp({ licenceKeys }).
 * There is deliberately no environment variable to add a key: whoever runs the server could otherwise sign
 * their own licences.
 */
import type { LicenceKeys } from './licence.js';

export const LICENCE_PUBLIC_KEYS: LicenceKeys = {
  // 'navirack-2026-1': '-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----\n',
};
