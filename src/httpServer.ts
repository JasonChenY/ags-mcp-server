/**
 * Copyright (c) Tencent.
 *
 * Licensed under the Apache License, Version 2.0 (the "License").
 */

import http from 'http';
import https from 'https';
import crypto from 'crypto';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { createTokenVerifier } from './auth/tokenVerifier.js';
import { createGatewayIdentityResolver } from './auth/gateway.js';
import { PROTECTED_RESOURCE_METADATA_PATH, protectedResourceMetadata, bearerChallenge } from './auth/resourceMetadata.js';
import { browserContextGetter } from './sandboxContext.js';
import { addSandboxTools } from './wrapServer.js';
import { createConnection } from './pwmcp.js';
import { startStagingReaper, cleanupSessionStaging } from './staging.js';
import { testDebug } from './log.js';

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { TokenVerifier } from './auth/tokenVerifier.js';
import type { GatewayIdentityResolver } from './auth/gateway.js';
import type { AuthConfig, AuthContext, GatewayAuthConfig } from './auth/types.js';
import type { SandboxRegistry } from './sandbox/registry.js';

export type TlsOptions = { key: string | Buffer, cert: string | Buffer };

/**
 * How this server establishes caller identity.
 * - `oauth2` without `config` is open mode (no auth; every caller shares one sandbox) — local/dev only.
 * - `gateway` trusts identity headers asserted by an upstream gateway that validated the token.
 */
export type StartAuth =
  | { mode: 'oauth2'; config?: AuthConfig }
  | { mode: 'gateway'; config: GatewayAuthConfig };

export type StartOptions = {
  host?: string;
  port: number;
  tls?: TlsOptions;
  auth: StartAuth;
  registry: SandboxRegistry;
  /** Passed through to Playwright's createConnection (browser comes from contextGetter). */
  mcpConfig?: unknown;
  /** When false, Playwright's browser_* tools are hidden (server only serves sandbox_* tools). Default true. */
  exportPlaywrightTools?: boolean;
};

const ANONYMOUS: AuthContext = { userId: 'default' };

/** An MCP session is bound to the identity that created it, so one user can't drive another's session. */
type SessionEntry = { transport: StreamableHTTPServerTransport, owner: string };

async function createUserServer(options: StartOptions, authContext: AuthContext, sessionId: string): Promise<Server> {
  const server = await createConnection(options.mcpConfig, browserContextGetter(options.registry, authContext));
  addSandboxTools(server, options.registry, authContext, sessionId, options.exportPlaywrightTools ?? true);
  return server;
}

export async function startServer(options: StartOptions): Promise<void> {
  const { host, port, tls, auth } = options;
  const oauthConfig = auth.mode === 'oauth2' ? auth.config : undefined;
  const gatewayConfig = auth.mode === 'gateway' ? auth.config : undefined;

  if (oauthConfig && !tls)
    console.error('Warning: bearer auth is enabled over plain HTTP; ensure TLS is terminated by a trusted reverse proxy.');
  // Enforced here too, not just in resolveAuthConfig: startServer is exported and may be called
  // with a hand-built config from JS, where a missing audience would reach jose as `undefined`
  // and silently disable the aud check rather than fail.
  if (oauthConfig && !oauthConfig.audience?.trim())
    throw new Error('auth.config.audience is required when auth mode is oauth2.');

  // Clear orphaned upload staging from a previous run, then reap stale dirs periodically.
  startStagingReaper(30 * 60 * 1000);

  const verify: TokenVerifier | undefined = oauthConfig ? await createTokenVerifier(oauthConfig) : undefined;
  const resolveIdentity: GatewayIdentityResolver | undefined = gatewayConfig ? createGatewayIdentityResolver(gatewayConfig) : undefined;
  // The advertised resource and the challenge's `resource_metadata` URL both come from the
  // configured resource identifier (RFC 9728) — never from Host / X-Forwarded-*, which are
  // caller-controlled and would let a forged header point clients at an attacker-chosen metadata
  // document, and thus an attacker-run authorization server. Resolved at startup so a malformed
  // value fails fast rather than throwing inside a request handler.
  const configuredResource = oauthConfig ? parseResourceUrl(oauthConfig.resource) : undefined;
  const configuredMetadataUrl = configuredResource
    ? new URL(PROTECTED_RESOURCE_METADATA_PATH, configuredResource.origin).href
    : undefined;

  if (gatewayConfig) {
    console.error(`Auth: gateway-asserted identity  user_id=${gatewayConfig.userIdHeader}  username=${gatewayConfig.usernameHeader}  trusted_sources=${gatewayConfig.trustedProxies.join(', ')}`);
  } else if (!oauthConfig) {
    console.error('Auth: disabled (open mode — every caller shares one sandbox; set AGS_MCP_AUTH_MODE to enable auth)');
  } else if (oauthConfig.clientId) {
    console.error(`Auth: confidential-client introspection  client_id=${oauthConfig.clientId}  issuer=${oauthConfig.issuer}`);
  } else {
    console.error(`Auth: JWKS local verification  issuer=${oauthConfig.issuer}`);
  }

  if (configuredMetadataUrl) {
    console.error(`Resource metadata: ${configuredMetadataUrl}`);
    console.error(`Resource identifier: ${configuredResource!.href}`);
  }

  const caps = (options.mcpConfig as any)?.capabilities as string[] | undefined;
  if (caps?.length)
    console.error(`Playwright caps: ${caps.join(', ')}`);

  const sessions = new Map<string, SessionEntry>();

  const httpServer: http.Server = tls ? https.createServer({ key: tls.key, cert: tls.cert }) : http.createServer();

  httpServer.on('request', async (req, res) => {
    const url = new URL(`http://localhost${req.url}`);
    testDebug(`request: ${req.method} ${req.url} from ${req.socket.remoteAddress ?? 'unknown'}`);
    testDebug(`request headers: ${formatHeaders(req.headers)}`);

    // Liveness probe for the gateway / load balancer; never authenticated, reveals nothing.
    if (url.pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    // Unauthenticated discovery endpoint (RFC 9728). In gateway mode the gateway owns this.
    if (oauthConfig && url.pathname === PROTECTED_RESOURCE_METADATA_PATH) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(protectedResourceMetadata({ ...oauthConfig, resource: configuredResource!.href })));
      return;
    }

    let authContext: AuthContext;
    if (resolveIdentity) {
      try {
        authContext = resolveIdentity(req);
      } catch (error) {
        // Fail closed, and never echo the reason to the caller — detail goes to the debug log only.
        testDebug(`gateway identity rejected: ${String((error as Error).message)}`);
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
    } else if (verify) {
      const bearer = extractBearer(req);
      if (!bearer) {
        res.writeHead(401, { 'WWW-Authenticate': bearerChallenge(configuredMetadataUrl!) });
        res.end('Unauthorized');
        return;
      }
      try {
        authContext = await verify(bearer);
      } catch (error) {
        res.writeHead(401, { 'WWW-Authenticate': bearerChallenge(configuredMetadataUrl!, 'invalid_token', String((error as Error).message)) });
        res.end('Unauthorized');
        return;
      }
    } else {
      authContext = ANONYMOUS;
    }

    await handleStreamable(options, req, res, sessions, authContext);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.on('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const scheme = tls ? 'https' : 'http';
  console.error(`AGS remote MCP server listening on ${scheme}://${host ?? 'localhost'}:${port}/mcp`);
}

async function handleStreamable(options: StartOptions, req: http.IncomingMessage, res: http.ServerResponse, sessions: Map<string, SessionEntry>, authContext: AuthContext) {
  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  if (sessionId) {
    const session = sessions.get(sessionId);
    if (!session) {
      res.statusCode = 404;
      res.end('Session not found');
      return;
    }
    if (session.owner !== authContext.userId) {
      testDebug(`session ${sessionId} belongs to another user; rejecting`);
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }
    await session.transport.handleRequest(req, res);
    return;
  }

  if (req.method === 'POST') {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: async (sid: string) => {
        testDebug(`create session ${sid} for ${authContext.username ?? authContext.userId}`);
        const server = await createUserServer(options, authContext, sid);
        await server.connect(transport);
        sessions.set(sid, { transport, owner: authContext.userId });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
        void cleanupSessionStaging(transport.sessionId);
      }
    };
    await transport.handleRequest(req, res);
    return;
  }

  res.statusCode = 400;
  res.end('Invalid request');
}

function extractBearer(req: http.IncomingMessage): string | undefined {
  const header = req.headers['authorization'];
  const value = Array.isArray(header) ? header[0] : header;
  const match = value ? /^Bearer (.+)$/i.exec(value) : null;
  return match?.[1];
}

/**
 * Parse the configured resource identifier once at startup. A malformed value fails here rather
 * than throwing inside a request handler.
 */
function parseResourceUrl(resource: string): URL {
  try {
    return new URL(resource);
  } catch {
    throw new Error(`AGS_MCP_RESOURCE_URL must be an absolute URL (e.g. https://host:8443/mcp), got "${resource}".`);
  }
}

/**
 * Headers whose value is a credential and must never reach the log: an access token, a session
 * cookie, or a proxy-authorization secret are all replayable by anyone who can read the logs.
 * Matching is on the exact lowercase name Node normalises to.
 */
const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
  'x-gateway-secret',
  'x-forwarded-client-cert',
]);

/** Render request headers for the debug log, with credential values replaced by their length. */
function formatHeaders(headers: http.IncomingHttpHeaders): string {
  return Object.entries(headers)
    .map(([name, value]) => {
      const rendered = Array.isArray(value) ? value.join(', ') : value ?? '';
      return `${name}=${SENSITIVE_HEADERS.has(name.toLowerCase()) ? `<redacted ${rendered.length} chars>` : rendered}`;
    })
    .join('  ');
}
