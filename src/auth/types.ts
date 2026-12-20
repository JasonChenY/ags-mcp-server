/**
 * Copyright (c) Tencent.
 *
 * Licensed under the Apache License, Version 2.0 (the "License").
 */

/**
 * How the server establishes caller identity.
 * - `oauth2`: this server validates the Bearer token itself (Resource Server).
 * - `gateway`: an upstream gateway validates the token and asserts the identity via trusted headers.
 */
export type AuthMode = 'oauth2' | 'gateway';

/** Configuration for running behind a trusted auth gateway. */
export type GatewayAuthConfig = {
  /** Lowercase header carrying the stable user id (the gateway's `sub`). */
  userIdHeader: string;
  /** Lowercase header carrying the display name. */
  usernameHeader: string;
  /** Source addresses/CIDRs the gateway is allowed to connect from. Required. */
  trustedProxies: string[];
};

/** Configuration for running the MCP server as an OAuth2 Resource Server. */
export type AuthConfig = {
  /** OIDC issuer, e.g. `https://keycloak.eit217.cn/realms/eit217`. */
  issuer: string;
  /** JWKS endpoint. Defaults to `${issuer}/protocol/openid-connect/certs`. */
  jwksUri?: string;
  /**
   * Canonical resource identifier advertised in RFC 9728 metadata, and the base of the 401
   * challenge's `resource_metadata` URL. Must be the URL **as the client reaches this server** —
   * including any mount path a gateway puts in front of it — because the MCP SDK rejects metadata
   * whose `resource` isn't origin-identical to, and a path prefix of, the URL the client requested.
   * Deliberately not derived from `Host` / `X-Forwarded-*`: those are caller-controlled, so a
   * forged value would point clients at an attacker-chosen metadata document, and thus an
   * attacker-run authorization server.
   */
  resource: string;
  /**
   * Expected `aud` claim (Keycloak client-audience mapper value, e.g. `ags-mcp-server`).
   * Required: it is deliberately NOT defaulted to `resource` — a resource URL and an audience
   * identifier are different things, and conflating them silently rejects every token.
   */
  audience: string;
  /** Optional allowlist of `azp` (client id) values. */
  allowedAzp?: string[];
  /** Authorization servers advertised in protected-resource metadata. Defaults to `[issuer]`. */
  authorizationServers?: string[];
  /** Confidential-client id for RFC 7662 token introspection. When both `clientId` and
   *  `clientSecret` are set, incoming tokens are validated via the introspection endpoint
   *  instead of local JWKS signature verification. */
  clientId?: string;
  /** Client secret paired with `clientId`. */
  clientSecret?: string;
};

/** Identity extracted from a validated access token, bound to a session. */
export type AuthContext = {
  /** Stable user id (JWT `sub`); multi-tenant key. */
  userId: string;
  /** Display name (JWT `preferred_username`). */
  username?: string;
};
