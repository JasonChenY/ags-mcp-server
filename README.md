# ags-remote-mcp

Remote, multi-user browser MCP server for **Tencent Cloud AgentSandbox (AGS)**.

It is a thin, standalone service that wraps Playwright's built-in MCP implementation
(shipped inside `playwright-core` as `coreBundle.tools.createConnection`) and adds:

- **Two auth modes** over HTTP(S) — `AGS_MCP_AUTH_MODE=oauth2` (default): this server acts as an
  OAuth2 Resource Server, validating a Keycloak-issued `Bearer` token by **token introspection**
  (RFC 7662, confidential client) or local **JWKS** signature verification, and serving RFC 9728
  protected-resource metadata plus a 401 challenge. `AGS_MCP_AUTH_MODE=gateway`: an upstream
  gateway validates the token and asserts the caller identity via trusted headers, while this
  server keeps per-user sandbox isolation.
- **Per-user AgentSandbox backend** — each authenticated user (`sub`) gets an isolated E2B/AGS
  browser sandbox, injected into Playwright MCP via the `createConnection(config, contextGetter)`
  hook (CDP over HTTPS with an `X-Access-Token` header).
- **Sandbox lifecycle** — idle sandboxes auto-hibernate (`lifecycle.onTimeout='pause'`,
  `autoResume`), resume on next use, and are tracked in PostgreSQL (released rows kept as history).
- **Sandbox-management tools** — `browser_sandbox_pause` / `browser_sandbox_delete`, merged into
  Playwright's core tool set.

It depends only on `playwright-core` (no dependency on the `@playwright/mcp` wrapper package).

## 架构 · 用户交互时序

下图为单张用户交互时序图(授权服务器 / Postgres / AGS 沙箱 / 平台 E2B APIkey 全部体现;源见 `docs/sequence.py`,改消息后重跑即可重出图)。

```
用户                 Agent           授权服务器            ags-remote-mcp        Postgres             沙箱
  |                  |                  |                  |                  |                  |
=========================================================================================================
阶段① 登录(仅首次,之后自动续期)
=========================================================================================================
  |                  |                  |                  |                  |                  |
  ------[1]发起-------->                  |                  |                  |                  |
  |                  ----------[2]连/mcp(无token)------------>                  |                  |
  |                  <-------------[3]401挑战-----------------                  |                  |
  |                  --[4]授权码+PKCE------>                  |                  |                  |
  |                  |                  | 登录✓              |                  |                  |
  |                  <----[5]token-------                  |                  |                  |
=========================================================================================================
阶段② 操作:打开网页
=========================================================================================================
  |                  |                  |                  |                  |                  |
  ----[6]打开网页-------->                  |                  |                  |                  |
  |                  ----------[7]navigate+Bearer---------->                  |                  |
  |                  |                  <----[8]取JWKS-------                  |                  |
  |                  |                  ------[9]验签-------->                  |                  |
  |                  |          ①从access|token提取用户: userId=sub                |                  |
  |                  |                  |                  --[10]查活跃沙箱-------->                  |
  |                  |                  |              ②查数据库 WHERE user_id=sub|                  |
  |                  |                  |                  <----[11]命中?--------                  |
  |                  |                  |                  --------------[12]create-------------->
  |                  |                  |               ③平台E2B_API_KEY建沙箱 + metadata{userId,sub} |
  |                  |                  |                  <---------[13]sandboxId+token----------
  |                  |                  |                  ----[14]INSERT----->                  |
  |                  |                  |         ④写数据库 user_id=sub, state=running               |
  |                  |                  |                  ------------[15]connectCDP------------>
  |                  |                  |                  <------------[16]快照+截图-----------------
  |                  <--------------[17]结果------------------                  |                  |
  <--[18]看到网页---------                  |                  |                  |                  |
=========================================================================================================
阶段③ 续用/休眠(用户无感)
=========================================================================================================
  |                  |                  |                  |                  |                  |
  |                  |                  |                  |                  |                  | 空闲→pause
  |                  |                  |                  -----[s]paused----->                  |
  |                  |                  |                  |                  |                  | 再用→resume
  |                  |                  |                  |                  |                  | 删除→kill
  |                  |                  |                  ----[d]deleted----->                  |

四个关键机制(图中 ①②③④)
  ① 从 access token 提取用户 : 验签后取 JWT 的 sub→userId、preferred_username→username
  ② 数据库(Postgres)        : 建沙箱前查 getActive(user_id=sub);后文 ④ 写入;pause/delete 改状态
  ③ 访问 AGS 沙箱的 APIkey    : 平台单个 E2B_API_KEY 只在服务端,代表平台 create/connect/kill 沙箱
  ③ 创建沙箱带用户标识        : Sandbox.create(..., metadata={userId:用户名, sub})
  ④ 写数据库                  : INSERT sandboxes(sandbox_id, user_id=sub, username, state='running')

图例(编号对应箭头)
  [1]  用户发起使用
  [2]  Agent 连 /mcp(尚无 token)
  [3]  服务端 401 + WWW-Authenticate,指向 .well-known
  [4]  走授权码 + PKCE,拉起浏览器登录授权服务器
  [5]  换得 access token(JWT,含 sub 唯一ID + preferred_username 用户名)
  [6]  用户:"打开网页"
  [7]  browser_navigate,带 Authorization: Bearer <JWT>
  [8]  ags-remote-mcp 向授权服务器取 JWKS 公钥
  [9]  本地验签 iss/aud/RS256 → 提取 userId=sub、username=preferred_username
  [10] 查库:该用户有无活跃沙箱  SELECT ... WHERE user_id=sub AND state<>'deleted'
  [11] 命中则恢复(Sandbox.connect+autoResume);未命中走 [12] 新建
  [12] Sandbox.create(apiKey=平台 E2B_API_KEY, metadata={userId:用户名, sub},
                      lifecycle:onTimeout=pause)   ← 建沙箱即打上用户标识
  [13] 返回 sandboxId + envdAccessToken
  [14] 落库 INSERT sandboxes(sandbox_id, user_id=sub, username, state='running')
  [15] connectOverCDP(https://<host>/cdp, header X-Access-Token=沙箱token)
       (用户 JWT 绝不透传给沙箱)
  [16] Playwright 驱动 Chromium → 页面快照 + 截图回传
  [17]/[18] 结果回到用户
  [s]  空闲自动休眠 → setState('paused')(状态保留,再用自动 resume)
  [d]  删除 → Sandbox.kill + setState('deleted')+released_at(软删,留历史)

两段鉴权分离:[7] 用户段=OAuth Bearer 认人(sub);[15] 沙箱段=X-Access-Token 认沙箱。
平台 E2B_API_KEY 只在服务端,代表平台建/连/删沙箱,绝不下发客户端。
```

## Build & run

```bash
npm ci
npm run build        # tsc -> lib/
node lib/cli.js      # configured entirely via env (see below)
```

On startup the server logs the active auth mode, the resource-metadata URL, and Playwright
capabilities, e.g.:

```
Auth: confidential-client introspection  client_id=ags-mcp-server  issuer=https://keycloak.eit217.cn/realms/eit217
Resource metadata: http://172.16.137.128:18080/.well-known/oauth-protected-resource
Resource identifier: http://172.16.137.128:18080/mcp-servers/ags-mcp-server
Playwright caps: vision, pdf
AGS remote MCP server listening on https://0.0.0.0:8443/mcp
```

Set `DEBUG=ags:mcp` to see each request's method/URL/peer and its headers — the usual starting
point when a client can't fetch the metadata document and so never reaches the login page.
Credential headers (`authorization`, `cookie`, `x-api-key`, …) are logged as `<redacted N chars>`,
never verbatim.

```
ags:mcp request: POST /mcp from 10.0.0.5
ags:mcp request headers: host=gw.example.com  authorization=<redacted 812 chars>  x-forwarded-proto=https  x-forwarded-host=gw.example.com
```

## Configuration (environment variables)

**Mode** — `oauth2` (default) or `gateway`. An unrecognised value fails at startup. In `oauth2`
mode, auth is enabled only when both `AGS_MCP_OIDC_ISSUER` and `AGS_MCP_RESOURCE_URL` are set;
otherwise the server runs open (local/dev, every caller shares one sandbox).

**Both modes:**

| Env | Purpose |
|-----|---------|
| `AGS_MCP_AUTH_MODE` | `oauth2` (default) or `gateway` |
| `E2B_API_KEY`, `E2B_DOMAIN` | AGS sandbox platform credentials (e.g. `ap-shanghai.tencentags.com`) |
| `AGS_MCP_HOST` / `AGS_MCP_PORT` | bind host/port (default `0.0.0.0` / `8931`) |
| `AGS_MCP_TLS_CERT` / `AGS_MCP_TLS_KEY` | optional in-process HTTPS (else terminate TLS at a reverse proxy) |
| `AGS_MCP_DATABASE_URL` | optional PostgreSQL connection for the user→sandbox mapping |
| `AGS_MCP_SANDBOX_TEMPLATE` | sandbox template (default `browser-v1`) |
| `AGS_MCP_SANDBOX_TIMEOUT_MS` | idle-before-hibernate timeout (default `300000`) |
| `EXPORT_PLAYWRIGHT_TOOLS` | when `false`, hide Playwright's `browser_*` tools (serve only `sandbox_*`; default `true`) |
| `PLAYWRIGHT_MCP_CAPS` | comma-separated extra Playwright MCP capabilities, e.g. `vision,pdf,devtools` (same values as playwright-mcp's `--caps`) |

**`oauth2` mode only:**

| Env | Purpose |
|-----|---------|
| `AGS_MCP_OIDC_ISSUER` | Keycloak issuer, e.g. `https://keycloak.eit217.cn/realms/eit217` |
| `AGS_MCP_RESOURCE_URL` | canonical resource URL advertised in metadata — must be the URL **the client** uses |
| `AGS_MCP_AUDIENCE` | **required** — expected token `aud` (Keycloak audience mapper value, e.g. `ags-mcp-server`) |
| `AGS_MCP_CLIENT_ID` | confidential-client id for token introspection (e.g. `ags-mcp-server`) |
| `AGS_MCP_CLIENT_SECRET` | secret paired with `AGS_MCP_CLIENT_ID`; enables introspection when both are set |
| `AGS_MCP_ALLOWED_AZP` | optional comma-separated `azp` (client_id) allowlist |
| `AGS_MCP_JWKS_URI` | override JWKS URL for local verification (defaults to `${issuer}/protocol/openid-connect/certs`) |

**`gateway` mode only:**

| Env | Purpose |
|-----|---------|
| `AGS_MCP_GATEWAY_TRUSTED_PROXIES` | **required** — comma-separated addresses/CIDRs the gateway may connect from |
| `AGS_MCP_GATEWAY_USER_ID_HEADER` | header carrying the stable user id (the gateway's `sub`); default `x-auth-user-id` |
| `AGS_MCP_GATEWAY_USERNAME_HEADER` | header carrying the display name; default `x-auth-username` |

## Authentication

`AGS_MCP_AUTH_MODE` selects how caller identity is established. Either way the resulting `userId`
is the sandbox tenancy key, so identity must be trustworthy in both modes.

### `oauth2` (default) — this server validates the token

The server is an OAuth2 **Resource Server**. It validates the `Bearer` access token on every
request and derives the caller identity from `sub` (used to isolate the per-user sandbox).

Two verification modes, chosen automatically:

- **Confidential-client introspection (recommended)** — set `AGS_MCP_CLIENT_ID` +
  `AGS_MCP_CLIENT_SECRET`. The server discovers the `introspection_endpoint` from the OIDC
  Discovery document (`${issuer}/.well-known/openid-configuration`) and calls Keycloak's
  introspection endpoint (RFC 7662). Works for opaque tokens and honours real-time revocation.
- **JWKS local verification (fallback)** — when no client credentials are set, the server
  validates the JWT signature against the issuer's JWKS. No network call per request, but
  revocation only takes effect at key-rotation cadence.

Both modes additionally enforce `iss`, `aud` (`AGS_MCP_AUDIENCE`, **required** — it is not
defaulted to the resource URL, see below), and, if configured, the `azp` allowlist
(`AGS_MCP_ALLOWED_AZP`).

`AGS_MCP_AUDIENCE` is required in `oauth2` mode; startup fails without it. A resource URL and an
audience identifier are different things: your Keycloak audience mapper sets `aud` to a client id
(e.g. `ags-mcp-server`), while `AGS_MCP_RESOURCE_URL` is a URL. Defaulting the former to the
latter made every token fail validation with no hint as to why, so the fallback is gone — set it
explicitly to the value the mapper emits.

The 401 challenge's `resource_metadata` URL and the advertised `resource` are both derived from
`AGS_MCP_RESOURCE_URL` — never from `Host` / `X-Forwarded-*`, which are caller-controlled and
would let a forged header point clients at an attacker-chosen metadata document, and thus an
attacker-run authorization server. It must be an absolute URL (a malformed value fails at startup).

#### Behind a reverse proxy

**`AGS_MCP_RESOURCE_URL` must be the URL the client actually uses to reach this server**, including
any mount path the gateway puts in front of it — not the address the server listens on, and not
the backend's own idea of its path. The MCP SDK rejects metadata whose `resource` isn't compatible
with the URL the client requested: `checkResourceAllowed` requires an **identical origin** (scheme,
host, port) *and* that the requested path starts with the advertised path on a `/` boundary.

So for a gateway mounting this server at `http://172.16.137.128:18080/mcp-servers/ags-mcp-server`
and rewriting to `/mcp`:

```bash
-e AGS_MCP_RESOURCE_URL=http://172.16.137.128:18080/mcp-servers/ags-mcp-server
```

Advertising `http://172.16.137.128:18080/mcp` fails even though the origin is right — the path
isn't a prefix of what the client requested. Forwarded headers are ignored, so this one value is
the whole story; if the gateway's public URL changes, change it here.

The gateway must also forward `/.well-known/oauth-protected-resource` at the public origin (the
challenge points at `<origin>/.well-known/oauth-protected-resource`) — that's the document a
client fetches to discover `authorization_servers`.

#### Keycloak: two clients

The confidential client used by the server must be **separate** from the public client used by
end-user MCP clients — never share a confidential secret with software running on user devices.

| Client | Type | Used by | Purpose |
|--------|------|---------|---------|
| `ags-mcp-server` | Confidential | this server | authenticate to the introspection endpoint |
| `ags-mcp-client` | Public (PKCE) | MCP clients (Claude Desktop, etc.) | authorization-code + PKCE login to obtain tokens |

`ags-mcp-server` — Client authentication **ON**; Standard flow / Direct access grants **OFF**;
Service accounts **OFF**. Copy its secret into `AGS_MCP_CLIENT_SECRET`.

`ags-mcp-client` — Client authentication **OFF** (Public); Standard flow **ON**; set Valid
Redirect URIs to the MCP client's callback; enable PKCE (`S256`). Add an **Audience** protocol
mapper on its dedicated scope with *Included Client Audience* = `ags-mcp-server`, so issued tokens
carry `aud: ags-mcp-server` (matches `AGS_MCP_AUDIENCE` and authorizes introspection).

> Keycloak allows a client to introspect a token when the token's `aud` includes that client's id.
> The audience mapper above is what makes introspection succeed — no admin/`realm-management`
> roles are needed on the server client.

#### Run it (oauth2)

```bash
docker run -d --name ags-mcp-server --restart unless-stopped \
  -p 8443:8443 \
  -e E2B_API_KEY=<e2b-api-key> \
  -e E2B_DOMAIN=ap-shanghai.tencentags.com \
  -e AGS_MCP_AUTH_MODE=oauth2 \
  -e AGS_MCP_OIDC_ISSUER=https://keycloak.eit217.cn/realms/eit217 \
  -e AGS_MCP_RESOURCE_URL=https://ags-mcp-server.eit217.cn:8443/mcp \
  -e AGS_MCP_AUDIENCE=ags-mcp-server \
  -e AGS_MCP_CLIENT_ID=ags-mcp-server \
  -e AGS_MCP_CLIENT_SECRET=<keycloak-client-secret> \
  -e AGS_MCP_DATABASE_URL=postgresql://<user>:<password>@<host>:5432/agsmcp \
  -e AGS_MCP_HOST=0.0.0.0 \
  -e AGS_MCP_PORT=8443 \
  -e AGS_MCP_TLS_CERT=/certs/fullchain.pem \
  -e AGS_MCP_TLS_KEY=/certs/privkey.pem \
  -e AGS_MCP_SANDBOX_TEMPLATE=<sandbox-template> \
  -e AGS_MCP_SANDBOX_TIMEOUT_MS=300000 \
  -e EXPORT_PLAYWRIGHT_TOOLS=true \
  -e PLAYWRIGHT_MCP_CAPS=vision,pdf \
  -v /path/to/certs:/certs:ro \
  <registry>/ags-remote-mcp:<tag>
```

`AGS_MCP_RESOURCE_URL` above is the URL the client uses. Behind a gateway, set it to the
gateway's public URL including any mount path (see above). Omit `AGS_MCP_TLS_CERT` /
`AGS_MCP_TLS_KEY` when TLS terminates at the gateway, and drop `AGS_MCP_CLIENT_ID` /
`AGS_MCP_CLIENT_SECRET` to fall back to local JWKS verification.

### `gateway` — an upstream gateway validates the token

Set `AGS_MCP_AUTH_MODE=gateway` when a gateway in front of this server owns the whole OAuth2 flow:
it issues the 401 challenge, serves the RFC 9728 protected-resource metadata, validates the token
(signature, `iss`, `aud`, `exp`, `azp`, revocation), and only then forwards the request here.
This server no longer validates any token — it reads the identity the gateway asserts, from
`AGS_MCP_GATEWAY_USER_ID_HEADER` (default `x-auth-user-id`, required) and
`AGS_MCP_GATEWAY_USERNAME_HEADER` (default `x-auth-username`, optional).

**`AGS_MCP_GATEWAY_TRUSTED_PROXIES` is mandatory**, or the server refuses to start. The identity
headers are only as trustworthy as the channel they arrive on, and any client can set them — with
no allowlist, any caller could claim any identity and thus any other user's sandbox. Source address
is the only trust anchor, so **this server must not be reachable from outside the listed
addresses**: anything that can open a TCP connection from an allowlisted address can assert any
identity.

The gateway must **overwrite (not append) these headers** on every forwarded request, so a client's
own `X-Auth-User-Id` can never survive. The server then:

- rejects (403) any request from outside the allowlist or lacking a valid identity — it never falls
  back to a shared anonymous sandbox, and the 403 body carries no reason (detail goes to `DEBUG=ags:mcp`);
- rejects (403) a request whose `mcp-session-id` belongs to a different user, so a session can't be
  driven across identities;
- does **not** serve `/.well-known/oauth-protected-resource` or emit `WWW-Authenticate` — the
  gateway owns both;
- exposes unauthenticated `GET /healthz` for upstream health checks.

`userId` is constrained to `[A-Za-z0-9._:@+-]{1,128}`; the username is stripped of control
characters and capped at 256 chars.

#### Run it (gateway)

```bash
docker run -d --name ags-mcp-server --restart unless-stopped \
  -p 8931:8931 \
  -e E2B_API_KEY=<e2b-api-key> \
  -e E2B_DOMAIN=ap-shanghai.tencentags.com \
  -e AGS_MCP_AUTH_MODE=gateway \
  -e AGS_MCP_GATEWAY_TRUSTED_PROXIES=<gateway-address-or-cidr> \
  -e AGS_MCP_DATABASE_URL=postgresql://<user>:<password>@<host>:5432/agsmcp \
  -e AGS_MCP_HOST=0.0.0.0 \
  -e AGS_MCP_PORT=8931 \
  -e AGS_MCP_SANDBOX_TEMPLATE=<sandbox-template> \
  <registry>/ags-remote-mcp:<tag>
```

No `AGS_MCP_RESOURCE_URL`, `AGS_MCP_AUDIENCE` or OIDC settings are needed here — the gateway owns
discovery and token validation. The gateway must inject the identity headers itself.

> Bind the container to a network only the gateway can reach — that network boundary, plus
> `AGS_MCP_GATEWAY_TRUSTED_PROXIES`, is the whole defence. A gateway on a dynamic address (e.g. a
> k8s Pod IP) must be covered by a CIDR wide enough to include it.

## MCP client configuration

Point the client at the server's `/mcp` endpoint and use the **public** client for OAuth:

```jsonc
{
  "mcpServers": {
    "ags-mcp-server": {
      "type": "http",
      "url": "https://ags-mcp-server.eit217.cn:8443/mcp",
      "oauth": {
        "clientId": "ags-mcp-client",
        "callbackPort": 8765
      }
    }
  }
}
```

## Docker

Build/pull the image, then run with configuration passed as environment variables. Per-mode run
commands are in the Authentication section above — [oauth2](#run-it-oauth2) and
[gateway](#run-it-gateway).

General notes for either mode:

- **Secrets** — do **not** bake them into the image; pass them at runtime (`--env-file` / a secret
  store).
- **TLS** — terminate at a reverse proxy (recommended), or mount certs and set `AGS_MCP_TLS_CERT` /
  `AGS_MCP_TLS_KEY`.
- **Slow DNS** — when the Keycloak hostname resolves slowly inside the container, pin it:
  `docker run --add-host keycloak.eit217.cn:<internal-ip> ...` (`oauth2` mode).
- **Debugging** — add `-e DEBUG=ags:mcp` to log each request's method/URL/peer and headers.

## Upstream tracking

The browser tools come from `playwright-core` (pinned in `package.json`). To pick up upstream
changes, bump the `playwright-core` version and re-test — note `createConnection` /
`coreBundle` are internal Playwright APIs and may change between releases.
