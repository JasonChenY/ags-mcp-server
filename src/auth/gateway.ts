/**
 * Copyright (c) Tencent.
 *
 * Licensed under the Apache License, Version 2.0 (the "License").
 */

import type { IncomingMessage } from 'http';
import type { AuthContext, GatewayAuthConfig } from './types.js';
import { createTrustChecker, firstHeader } from './trustedProxy.js';

/** Raised when a request did not arrive from the trusted gateway, or carries no usable identity. */
export class GatewayAuthError extends Error {}

export type GatewayIdentityResolver = (req: IncomingMessage) => AuthContext;

/**
 * `userId` is the sandbox tenancy key: it is used as a map key, stored in Postgres, and passed
 * to the sandbox platform as metadata. Keep it to a conservative charset so a hostile or broken
 * gateway cannot inject path separators, SQL/log control characters, or unbounded values.
 */
const USER_ID_PATTERN = /^[A-Za-z0-9._:@+-]{1,128}$/;
const MAX_USERNAME_LENGTH = 256;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const HEADER_NAME_PATTERN = /^[a-z0-9-]+$/;

/**
 * Build the identity resolver for gateway mode.
 *
 * The gateway has already validated the caller's token; this server only has to decide whether
 * the request really came from that gateway, then read the asserted identity. Both checks are
 * fail-closed: an untrusted source or a missing/invalid identity header rejects the request
 * instead of falling back to a shared anonymous tenant.
 */
export function createGatewayIdentityResolver(config: GatewayAuthConfig): GatewayIdentityResolver {
  const isTrusted = createTrustChecker(config.trustedProxies);

  return (req: IncomingMessage): AuthContext => {
    if (!isTrusted(req))
      throw new GatewayAuthError('request did not arrive from the trusted gateway');

    const userId = firstHeader(req.headers[config.userIdHeader]);
    if (!userId)
      throw new GatewayAuthError(`missing ${config.userIdHeader} header`);
    if (!USER_ID_PATTERN.test(userId))
      throw new GatewayAuthError(`invalid ${config.userIdHeader} value`);

    const username = sanitizeUsername(firstHeader(req.headers[config.usernameHeader]));
    return { userId, username };
  };
}

/** Validate a gateway-supplied header name at startup so a typo fails loudly rather than silently 403ing. */
export function assertHeaderName(name: string, envName: string): void {
  if (!HEADER_NAME_PATTERN.test(name))
    throw new Error(`${envName} must be a lowercase HTTP header name (letters, digits, '-'), got "${name}".`);
}

/** Strip control characters (log/metadata injection) and bound the length; empty becomes undefined. */
function sanitizeUsername(raw: string | undefined): string | undefined {
  if (!raw)
    return undefined;
  const cleaned = raw.replace(CONTROL_CHARS, '').trim().slice(0, MAX_USERNAME_LENGTH);
  return cleaned || undefined;
}
