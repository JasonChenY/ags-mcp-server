/**
 * Copyright (c) Tencent.
 *
 * Licensed under the Apache License, Version 2.0 (the "License").
 */

import type { AuthConfig, AuthMode, GatewayAuthConfig } from './types.js';
import { assertHeaderName } from './gateway.js';

export type AuthCLIOptions = {
  oidcIssuer?: string;
  resourceUrl?: string;
  audience?: string;
  allowedAzp?: string[];
  clientId?: string;
  clientSecret?: string;
};

function commaSeparatedList(value: string | undefined): string[] | undefined {
  if (!value)
    return undefined;
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * Resolve the auth mode from `AGS_MCP_AUTH_MODE`. Defaults to `oauth2` (the Resource Server
 * behaviour). An unknown value is rejected rather than silently falling back, so a typo can't
 * quietly switch the server into a different trust model.
 */
export function resolveAuthMode(value = process.env.AGS_MCP_AUTH_MODE): AuthMode {
  const raw = (value ?? 'oauth2').trim().toLowerCase();
  if (raw === 'oauth2' || raw === 'gateway')
    return raw;
  throw new Error(`Invalid AGS_MCP_AUTH_MODE: "${value}" (expected "oauth2" or "gateway").`);
}

/**
 * Resolve gateway-mode config from the environment.
 *
 * `AGS_MCP_GATEWAY_TRUSTED_PROXIES` is mandatory: the identity headers are only as trustworthy as
 * the channel they arrive on, and any client can set them. With no allowlist the server would let
 * any caller claim any identity, so it refuses to start. Since this is the sole trust anchor, the
 * server must not be reachable from outside the listed addresses.
 */
export function resolveGatewayConfig(): GatewayAuthConfig {
  const userIdHeader = (process.env.AGS_MCP_GATEWAY_USER_ID_HEADER ?? 'x-auth-user-id').trim().toLowerCase();
  const usernameHeader = (process.env.AGS_MCP_GATEWAY_USERNAME_HEADER ?? 'x-auth-username').trim().toLowerCase();
  assertHeaderName(userIdHeader, 'AGS_MCP_GATEWAY_USER_ID_HEADER');
  assertHeaderName(usernameHeader, 'AGS_MCP_GATEWAY_USERNAME_HEADER');

  const trustedProxies = commaSeparatedList(process.env.AGS_MCP_GATEWAY_TRUSTED_PROXIES);
  if (!trustedProxies?.length)
    throw new Error('Gateway auth mode requires AGS_MCP_GATEWAY_TRUSTED_PROXIES (comma-separated gateway addresses or CIDRs). Without it, any caller could assert any identity via the gateway headers.');

  return { userIdHeader, usernameHeader, trustedProxies };
}

/**
 * Resolve Resource Server auth config from options and environment.
 * Returns `undefined` when unconfigured; throws if only one of issuer/resource is given.
 */
export function resolveAuthConfig(options: AuthCLIOptions): AuthConfig | undefined {
  const issuer = options.oidcIssuer ?? process.env.AGS_MCP_OIDC_ISSUER;
  const resource = options.resourceUrl ?? process.env.AGS_MCP_RESOURCE_URL;

  if (!issuer && !resource)
    return undefined;
  if (!issuer || !resource)
    throw new Error('Both an OIDC issuer (--oidc-issuer) and a resource URL (--resource-url) are required to enable auth.');

  const clientId = options.clientId ?? process.env.AGS_MCP_CLIENT_ID;
  const clientSecret = options.clientSecret ?? process.env.AGS_MCP_CLIENT_SECRET;
  if ((clientId && !clientSecret) || (!clientId && clientSecret))
    throw new Error('Both AGS_MCP_CLIENT_ID and AGS_MCP_CLIENT_SECRET are required to enable confidential-client introspection.');

  const audience = (options.audience ?? process.env.AGS_MCP_AUDIENCE)?.trim();
  if (!audience)
    throw new Error('AGS_MCP_AUDIENCE is required: set it to the `aud` value tokens must carry (the Keycloak audience mapper value, e.g. "ags-mcp-server"). It is not defaulted to AGS_MCP_RESOURCE_URL — a resource URL and an audience identifier are different things, and conflating them makes every token fail validation with no hint as to why.');

  return {
    issuer,
    resource,
    audience,
    jwksUri: process.env.AGS_MCP_JWKS_URI,
    allowedAzp: options.allowedAzp ?? commaSeparatedList(process.env.AGS_MCP_ALLOWED_AZP),
    clientId,
    clientSecret,
  };
}
