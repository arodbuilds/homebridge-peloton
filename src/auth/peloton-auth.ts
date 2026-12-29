/**
 * Peloton sign-in through Auth0 Universal Login, without a browser and without dependencies.
 *
 * This is the only file that knows Auth0 URLs, the client id, scopes, or HTML form handling.
 * When Peloton changes its login flow, the fix is inside this file (SPEC section 5).
 *
 * Flow written from observation of Peloton's Auth0 login on September 10 to 11, 2026. Endpoint and
 * parameter knowledge cross-checked against peloton-to-garmin, the Home Assistant Peloton
 * integration, and @dofek/peloton; no code was taken from them. revoke (1.0.3) was written from Auth0's
 * documented refresh token revocation endpoint alone, and rate limit handling from RFC 9110.
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { type RateLimitInfo, rateLimitInfo } from '../rate-limit.js';

/**
 * Everything Peloton-specific about the login. These constants are the only thing to change
 * when Peloton changes its login (tenant, client, redirect, or the Auth0 connection name).
 * tenant and connection were confirmed against the live login page in the build 1 Pi probe
 * (SPEC section 4.1 and section 15).
 */
export const PELOTON_AUTH = {
  /** Auth0 tenant base URL. */
  tenantUrl: 'https://auth.onepeloton.com',
  /** Public OAuth client id used by the members web app. */
  clientId: 'WVoJxVDdPoFx4RNewvvg6ch2mZ7bwnsM',
  /**
   * Redirect URI registered for that client. The login follows Auth0's redirect chain until a
   * Location points here (same scheme, host, and path; query ignored), then reads code and state
   * from that Location without following it.
   */
  redirectUri: 'https://members.onepeloton.com/callback',
  /** OAuth scopes. offline_access yields a refresh token. */
  scope: 'offline_access openid peloton-api.members:default',
  /** API audience. */
  audience: 'https://api.onepeloton.com/',
  /**
   * Auth0 tenant name. Confirmed: the login page carries it as auth0Tenant in window.injectedConfig,
   * and the credentials POST sends the parsed value. This constant is the reference the tests check.
   */
  tenant: 'peloton-prod',
  /**
   * Auth0 database connection name sent in the credentials POST. Confirmed: the client
   * configuration script lists the auth0 strategy with this single connection.
   */
  connection: 'pelo-user-password',
  /** Cookie Auth0 sets on the login page and the header it expects back on the credentials POST. */
  csrfCookie: '_csrf',
  csrfHeader: 'x-csrf-token',
  /** Path of the credentials POST on the tenant. */
  credentialsPath: '/usernamepassword/login',
  /** Path of the token endpoint on the tenant. */
  tokenPath: '/oauth/token',
  /** Path of Auth0's refresh token revocation endpoint on the tenant (POST, JSON body client_id and token). */
  revokePath: '/oauth/revoke',
  /** How long a revoke may take before it is abandoned, in milliseconds. */
  revokeTimeoutMs: 10_000,
  /** How long each page or redirect of the login may take, in milliseconds. */
  loginTimeoutMs: 10_000,
  /**
   * How long the token endpoint may take, in milliseconds. Longer than the others: refresh tokens rotate, so an
   * answer that is given up on may carry the only token that still works (SPEC section 7).
   */
  tokenTimeoutMs: 30_000,
} as const;

export type AuthStage =
  | 'authorize'
  | 'credentials'
  | 'callback'
  | 'exchange'
  | 'refresh'
  | 'verification_required'
  | 'state_mismatch'
  | 'expired_code'
  | 'malformed_callback'
  | 'revoke';

/**
 * Every auth failure. Carries the stage and, where there was one, the HTTP status and the
 * OAuth error code. rateLimited is true when the response was HTTP 429 or the CDN's rate limit
 * page, with retryAfter its Retry-After in seconds when usable (SPEC section 8.2). Never carries
 * response bodies, tokens, or the password.
 */
export class AuthError extends Error {
  public readonly stage: AuthStage;
  public readonly status?: number;
  /** OAuth error code such as invalid_grant, when the response carried one. */
  public readonly code?: string;
  public readonly rateLimited: boolean;
  public readonly retryAfter?: number;

  constructor(stage: AuthStage, status?: number, code?: string, rateLimit: RateLimitInfo = { rateLimited: false }) {
    super(status === undefined ? `Auth failed at ${stage}` : `Auth failed at ${stage} (HTTP ${status})`);
    this.name = 'AuthError';
    this.stage = stage;
    this.status = status;
    this.code = code;
    this.rateLimited = rateLimit.rateLimited;
    if (rateLimit.retryAfter !== undefined) {
      this.retryAfter = rateLimit.retryAfter;
    }
  }
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface BrowserStart {
  authorizeUrl: string;
  verifier: string;
  state: string;
}

export interface AuthOptions {
  /** Injectable clock, epoch milliseconds. Defaults to Date.now. */
  now?: () => number;
  /**
   * When set to a directory path, every HTML response of the login flow is written there with a
   * numbered name and all form values redacted. Token responses are never written. Off by default.
   */
  debugDump?: string;
  /**
   * Called once the login page has been parsed, just before the credentials POST, with the tenant
   * and connection the POST is about to use. The probe prints them so a Pi run confirms them.
   */
  onLoginPage?: (target: LoginTarget) => void;
}

/** What the credentials POST targets, as parsed from the login page and the constants above. */
export interface LoginTarget {
  auth0Domain: string;
  auth0Tenant: string;
  connection: string;
}

/**
 * Auth0's transaction as the login page embeds it in internalOptions. state is Auth0's own
 * transaction state, about 160 characters, and differs from the state on the authorize URL.
 * nonce and code_challenge echo what was sent on the authorize URL. Every other key is passed
 * through to the credentials POST verbatim.
 */
export interface LoginPageInternalOptions {
  state: string;
  nonce?: string;
  code_challenge?: string;
  _csrf?: string;
  [key: string]: unknown;
}

/**
 * The parts of window.injectedConfig on the login page that the credentials POST needs.
 * The page also carries assetsUrl, cdn, colors, dict, extraParams, icon, and widgetUrl, which are ignored.
 */
export interface LoginPageConfig {
  auth0Domain: string;
  auth0Tenant: string;
  callbackURL: string;
  clientID: string;
  internalOptions: LoginPageInternalOptions;
}

type FetchImpl = typeof fetch;

/**
 * Upper bound on the redirect chain after any single request. The live chain after the
 * credentials POST is six hops across auth.onepeloton.com and auth-orca.onepeloton.com
 * (SPEC section 4.1); twelve leaves room for Auth0 to add steps without looping forever.
 */
const MAX_REDIRECTS = 12;

const VERIFICATION_MARKERS = [
  /mfa[_-]?required/i,
  /\/mf\//i,
  /\/u\/mfa/i,
  /mfa-otp/i,
  /mfa-email/i,
  /mfa-sms/i,
  /verification[_ -]?code/i,
  /verify your (email|identity|account)/i,
  /one[- ]time (code|password)/i,
  /enter the code/i,
  /passwordless/i,
  /two[- ]factor/i,
  /multi[- ]?factor/i,
];

/**
 * Codes on the credentials POST that mean the password was wrong. access_denied is not one of
 * them: Auth0 uses it for request-shape failures too (AnomalyDetected, "Invalid state"), so it
 * counts only when the description says wrong password.
 */
const WRONG_PASSWORD_CODES = new Set([
  'invalid_user_password',
  'invalid_grant',
  'wrong_email_or_password',
  'invalid_password',
  'invalid_credentials',
  'too_many_attempts',
  'blocked_user',
]);

/* ------------------------------------------------------------------------------------------------
 * Public API
 * ---------------------------------------------------------------------------------------------- */

/**
 * Headless login with email and password. Drives Auth0 Universal Login end to end and returns tokens.
 */
export async function login(
  email: string,
  password: string,
  fetchImpl: FetchImpl = fetch,
  options: AuthOptions = {},
): Promise<Tokens> {
  const now = options.now ?? Date.now;
  const jar = new CookieJar();
  const dump = new DebugDump(options.debugDump);
  const verifier = randomUrlSafe(32);
  const state = randomUrlSafe(16);
  const nonce = randomUrlSafe(16);
  const challenge = codeChallenge(verifier);

  // 1. GET /authorize and follow to the login page, collecting cookies from every response.
  const authorizeUrl = buildAuthorizeUrl(challenge, state, nonce);
  const loginPage = await followRedirects(fetchImpl, jar, authorizeUrl, { method: 'GET' }, 'authorize');
  if (loginPage.kind === 'redirect_uri') {
    // An existing session would skip the login page. With a fresh jar this cannot happen; treat as failure.
    throw new AuthError('authorize', loginPage.status);
  }
  if (loginPage.status < 200 || loginPage.status >= 300) {
    throw new AuthError('authorize', loginPage.status, undefined, rateLimitInfo(loginPage.status, loginPage.body, loginPage.retryAfter, now()));
  }
  await dump.write('authorize-login-page', loginPage.body);
  // No verification check here: Universal Login bundles its Lock library and text dictionary, which
  // contain words such as "passwordless" and "verify your email" for every account. The check runs
  // on the credentials response, the callback page, and the token error path only.

  // 2. Read Auth0's transaction from window.injectedConfig on the login page. It must echo the
  //    challenge and nonce sent on the authorize URL; internalOptions.state is Auth0's own
  //    transaction state and is what the credentials POST has to carry.
  const config = parseLoginPageConfig(loginPage.body);
  if (config === undefined) {
    throw new AuthError('authorize', loginPage.status);
  }
  if (config.internalOptions.code_challenge !== challenge || config.internalOptions.nonce !== nonce) {
    throw new AuthError('state_mismatch', loginPage.status);
  }
  options.onLoginPage?.({
    auth0Domain: config.auth0Domain,
    auth0Tenant: config.auth0Tenant,
    connection: PELOTON_AUTH.connection,
  });

  // 3. POST the credentials as JSON: every internalOptions key verbatim (state, _csrf, _intstate,
  //    audience, code_challenge, code_challenge_method, nonce, protocol, response_type, scope) plus
  //    the client, redirect, tenant, connection, and the credentials. The body _csrf comes from the
  //    page config; the x-csrf-token header carries the _csrf cookie when Auth0 set one.
  const credentialsUrl = new URL(PELOTON_AUTH.credentialsPath, PELOTON_AUTH.tenantUrl);
  const csrf = jar.get(credentialsUrl, PELOTON_AUTH.csrfCookie);
  const credentialsBody: Record<string, unknown> = {
    ...config.internalOptions,
    client_id: PELOTON_AUTH.clientId,
    redirect_uri: config.callbackURL,
    tenant: config.auth0Tenant,
    connection: PELOTON_AUTH.connection,
    username: email,
    password,
  };
  const credentialsHeaders: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/html,application/json',
    origin: PELOTON_AUTH.tenantUrl,
    referer: loginPage.url,
  };
  if (csrf !== undefined) {
    credentialsHeaders[PELOTON_AUTH.csrfHeader] = csrf;
  }
  const credentialsResponse = await request(fetchImpl, jar, credentialsUrl.toString(), {
    method: 'POST',
    headers: credentialsHeaders,
    body: JSON.stringify(credentialsBody),
  }, 'credentials');
  const credentialsText = await readBody(credentialsResponse, 'credentials');

  if (credentialsResponse.status < 200 || credentialsResponse.status >= 300) {
    await dump.write('credentials-response', credentialsText);
    const rateLimit = rateLimitInfo(credentialsResponse.status, credentialsText, credentialsResponse.headers.get('retry-after'), now());
    throw classifyCredentialsFailure(credentialsResponse.status, credentialsText, rateLimit);
  }
  await dump.write('credentials-response', credentialsText);
  if (looksLikeVerification(credentialsText)) {
    throw new AuthError('verification_required', credentialsResponse.status);
  }

  // 4. Parse the auto-post form Auth0 returned and post it to its action, then follow the redirect
  //    chain that completes the session: /authorize/resume, the auth-orca.onepeloton.com SSO hops,
  //    /continue, and /authorize/resume again. Each host gets its own cookies; the form body is
  //    sent once. The walk stops at the first Location that is the redirect URI.
  const form = parseForm(credentialsText);
  if (form === undefined) {
    throw new AuthError('callback', credentialsResponse.status);
  }
  const actionUrl = new URL(form.action, credentialsUrl).toString();
  const callback = await followRedirects(fetchImpl, jar, actionUrl, {
    method: form.method,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'text/html',
      origin: PELOTON_AUTH.tenantUrl,
      referer: credentialsUrl.toString(),
    },
    body: new URLSearchParams(form.fields).toString(),
  }, 'callback');

  // 5. Do not follow the final redirect. Read code and state from its Location header. Auth0
  //    restores the state from the authorize URL here, not its transaction state.
  if (callback.kind !== 'redirect_uri') {
    await dump.write('callback-response', callback.body);
    if (looksLikeVerification(callback.body)) {
      throw new AuthError('verification_required', callback.status);
    }
    throw new AuthError('callback', callback.status, undefined, rateLimitInfo(callback.status, callback.body, callback.retryAfter, now()));
  }
  const redirect = parseCallbackLocation(callback.location, callback.status);
  if (redirect.state !== state) {
    throw new AuthError('state_mismatch', callback.status);
  }

  // 6. Exchange the code.
  return exchangeCode(redirect.code, verifier, fetchImpl, now);
}

/**
 * Refreshes tokens. Refresh tokens rotate: the returned refreshToken replaces the one passed in.
 * invalid_grant is surfaced as AuthError stage refresh with code invalid_grant; everything else is transient.
 */
export async function refresh(
  refreshToken: string,
  fetchImpl: FetchImpl = fetch,
  options: AuthOptions = {},
): Promise<Tokens> {
  const now = options.now ?? Date.now;
  const response = await tokenRequest(fetchImpl, {
    grant_type: 'refresh_token',
    client_id: PELOTON_AUTH.clientId,
    refresh_token: refreshToken,
  }, 'refresh', now);
  if (response.status < 200 || response.status >= 300) {
    throw new AuthError('refresh', response.status, response.errorCode, response.rateLimit);
  }
  return tokensFromResponse(response.json, now, 'refresh', response.status, refreshToken);
}

export interface RevokeOptions {
  /** Abandons the request after this many milliseconds. Defaults to PELOTON_AUTH.revokeTimeoutMs (10 s). */
  timeoutMs?: number;
}

/**
 * Revokes a refresh token with Auth0's documented revocation endpoint: POST {tenant}/oauth/revoke with
 * a JSON body of client_id and token. Redirects are not followed. Resolves on any 2xx; anything else,
 * a redirect included, is AuthError stage revoke with the HTTP status, and a network failure or the
 * timeout is AuthError stage revoke without one. The token is never logged or kept. Callers treat a
 * revoke as best effort (SPEC section 10, /remove).
 */
export async function revoke(refreshToken: string, fetchImpl: FetchImpl = fetch, options: RevokeOptions = {}): Promise<void> {
  const url = new URL(PELOTON_AUTH.revokePath, PELOTON_AUTH.tenantUrl).toString();
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_id: PELOTON_AUTH.clientId, token: refreshToken }),
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs ?? PELOTON_AUTH.revokeTimeoutMs),
    });
  } catch {
    throw new AuthError('revoke');
  }
  await response.text().catch(() => undefined);
  if (response.status < 200 || response.status >= 300) {
    throw new AuthError('revoke', response.status);
  }
}

/**
 * Starts the browser sign-in fallback. The caller keeps verifier and state for browserFinish.
 */
export function browserStart(): BrowserStart {
  const verifier = randomUrlSafe(32);
  const state = randomUrlSafe(16);
  const nonce = randomUrlSafe(16);
  return {
    authorizeUrl: buildAuthorizeUrl(codeChallenge(verifier), state, nonce),
    verifier,
    state,
  };
}

/**
 * Finishes the browser sign-in fallback from the pasted callback URL.
 */
export async function browserFinish(
  callbackUrl: string,
  verifier: string,
  state: string,
  fetchImpl: FetchImpl = fetch,
  options: AuthOptions = {},
): Promise<Tokens> {
  const now = options.now ?? Date.now;
  const parsed = parseCallbackUrl(callbackUrl);
  if (parsed.state !== state) {
    throw new AuthError('state_mismatch');
  }
  return exchangeCode(parsed.code, verifier, fetchImpl, now);
}

/* ------------------------------------------------------------------------------------------------
 * Token endpoint
 * ---------------------------------------------------------------------------------------------- */

async function exchangeCode(code: string, verifier: string, fetchImpl: FetchImpl, now: () => number): Promise<Tokens> {
  const response = await tokenRequest(fetchImpl, {
    grant_type: 'authorization_code',
    client_id: PELOTON_AUTH.clientId,
    code_verifier: verifier,
    code,
    redirect_uri: PELOTON_AUTH.redirectUri,
  }, 'exchange', now);
  if (response.status < 200 || response.status >= 300) {
    if (response.errorCode === 'invalid_grant') {
      throw new AuthError('expired_code', response.status, response.errorCode);
    }
    throw new AuthError('exchange', response.status, response.errorCode, response.rateLimit);
  }
  return tokensFromResponse(response.json, now, 'exchange', response.status);
}

interface TokenResponse {
  status: number;
  json: Record<string, unknown>;
  errorCode?: string;
  rateLimit: RateLimitInfo;
}

async function tokenRequest(fetchImpl: FetchImpl, body: Record<string, string>, stage: AuthStage, now: () => number): Promise<TokenResponse> {
  const url = new URL(PELOTON_AUTH.tokenPath, PELOTON_AUTH.tenantUrl).toString();
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(PELOTON_AUTH.tokenTimeoutMs),
    });
  } catch {
    throw new AuthError(stage);
  }
  let json: Record<string, unknown> = {};
  let text = '';
  try {
    text = await response.text();
    if (text.length > 0) {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object') {
        json = parsed as Record<string, unknown>;
      }
    }
  } catch {
    json = {};
  }
  const errorCode = typeof json.error === 'string' ? json.error : undefined;
  const rateLimit = rateLimitInfo(response.status, text, response.headers.get('retry-after'), now());
  return { status: response.status, json, errorCode, rateLimit };
}

function tokensFromResponse(
  json: Record<string, unknown>,
  now: () => number,
  stage: AuthStage,
  status: number,
  previousRefreshToken?: string,
): Tokens {
  const accessToken = json.access_token;
  const expiresIn = json.expires_in;
  const refreshToken = typeof json.refresh_token === 'string' && json.refresh_token.length > 0
    ? json.refresh_token
    : previousRefreshToken;
  if (typeof accessToken !== 'string' || accessToken.length === 0 || typeof expiresIn !== 'number' || refreshToken === undefined) {
    throw new AuthError(stage, status);
  }
  return { accessToken, refreshToken, expiresAt: now() + expiresIn * 1000 };
}

/* ------------------------------------------------------------------------------------------------
 * Authorize URL and PKCE
 * ---------------------------------------------------------------------------------------------- */

function buildAuthorizeUrl(challenge: string, state: string, nonce: string): string {
  const url = new URL('/authorize', PELOTON_AUTH.tenantUrl);
  url.searchParams.set('client_id', PELOTON_AUTH.clientId);
  url.searchParams.set('redirect_uri', PELOTON_AUTH.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', PELOTON_AUTH.scope);
  url.searchParams.set('audience', PELOTON_AUTH.audience);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

function randomUrlSafe(bytes: number): string {
  return randomBytes(bytes).toString('base64url');
}

function codeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/* ------------------------------------------------------------------------------------------------
 * Callback URL parsing
 * ---------------------------------------------------------------------------------------------- */

interface CallbackParams {
  code: string;
  state: string;
}

const REDIRECT = new URL(PELOTON_AUTH.redirectUri);

/**
 * Validates a pasted callback URL: host and path must match the registered redirect URI.
 * A trailing slash on the path and a missing scheme are tolerated.
 */
function parseCallbackUrl(raw: string): CallbackParams {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new AuthError('malformed_callback');
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new AuthError('malformed_callback');
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== REDIRECT.hostname) {
    throw new AuthError('malformed_callback');
  }
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path !== REDIRECT.pathname) {
    throw new AuthError('malformed_callback');
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (code === null || code.length === 0 || state === null) {
    throw new AuthError('malformed_callback');
  }
  return { code, state };
}

/**
 * Reads code and state from the Location header of the final redirect in the headless flow.
 */
function parseCallbackLocation(location: string | undefined, status: number): CallbackParams {
  if (location === undefined) {
    throw new AuthError('callback', status);
  }
  let url: URL;
  try {
    url = new URL(location, PELOTON_AUTH.tenantUrl);
  } catch {
    throw new AuthError('callback', status);
  }
  const error = url.searchParams.get('error');
  if (error !== null) {
    const description = url.searchParams.get('error_description') ?? '';
    if (looksLikeVerification(`${error} ${description}`)) {
      throw new AuthError('verification_required', status, error);
    }
    throw new AuthError('callback', status, error);
  }
  if (url.hostname.toLowerCase() !== REDIRECT.hostname || url.pathname.replace(/\/+$/, '') !== REDIRECT.pathname) {
    throw new AuthError('callback', status);
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (code === null || code.length === 0 || state === null) {
    throw new AuthError('callback', status);
  }
  return { code, state };
}

/* ------------------------------------------------------------------------------------------------
 * Credentials failure classification
 * ---------------------------------------------------------------------------------------------- */

function classifyCredentialsFailure(status: number, body: string, rateLimit: RateLimitInfo): AuthError {
  let code: string | undefined;
  let description = '';
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      for (const key of ['code', 'error', 'name']) {
        const value = record[key];
        if (typeof value === 'string') {
          code = value;
          break;
        }
      }
      for (const key of ['description', 'error_description', 'message']) {
        const value = record[key];
        if (typeof value === 'string') {
          description = value;
          break;
        }
      }
    }
  } catch {
    // Not JSON: fall through to text checks below.
  }
  const haystack = `${code ?? ''} ${description} ${body.slice(0, 2000)}`;
  if (looksLikeVerification(haystack)) {
    return new AuthError('verification_required', status, code, rateLimit);
  }
  const wrongPassword = (code !== undefined && WRONG_PASSWORD_CODES.has(code.toLowerCase()))
    || /wrong (email|username|user)( or|\/)? ?password/i.test(haystack)
    || /invalid (email|username)? ?(or|\/)? ?password/i.test(haystack)
    || status === 401;
  if (wrongPassword) {
    return new AuthError('credentials', status, code, rateLimit);
  }
  // Anything else on this step is not the user's credentials: a rate limit, an outage, or a
  // request Auth0 rejects (403 AnomalyDetected "Invalid state" when the body carries the wrong
  // state). The settings page then offers the browser fallback.
  return new AuthError('authorize', status, code, rateLimit);
}

function looksLikeVerification(text: string): boolean {
  return VERIFICATION_MARKERS.some((marker) => marker.test(text));
}

/* ------------------------------------------------------------------------------------------------
 * Login page configuration (window.injectedConfig)
 * ---------------------------------------------------------------------------------------------- */

/**
 * The login page embeds its configuration on one line as
 * window.injectedConfig = window.injectedConfig || "<base64 JSON>";
 * and decodes it with decodeURIComponent(escape(window.atob(...))), which is a UTF-8 decode.
 */
const INJECTED_CONFIG_PATTERN = /window\.injectedConfig\s*=\s*window\.injectedConfig\s*\|\|\s*(["'])([^"']*)\1/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Reads window.injectedConfig from the login page. Returns undefined when the line is missing,
 * the base64 does not decode, the JSON does not parse, or a field the credentials POST needs is
 * absent. Values are never logged; the caller maps undefined to AuthError stage authorize.
 */
export function parseLoginPageConfig(html: string): LoginPageConfig | undefined {
  const match = INJECTED_CONFIG_PATTERN.exec(html);
  const encoded = match?.[2];
  if (encoded === undefined || encoded.length === 0 || !BASE64_PATTERN.test(encoded)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object') {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const auth0Domain = record.auth0Domain;
  const auth0Tenant = record.auth0Tenant;
  const callbackURL = record.callbackURL;
  const clientID = record.clientID;
  const internalOptions = record.internalOptions;
  if (typeof auth0Domain !== 'string' || typeof auth0Tenant !== 'string' || auth0Tenant.length === 0
    || typeof callbackURL !== 'string' || callbackURL.length === 0 || typeof clientID !== 'string'
    || internalOptions === null || typeof internalOptions !== 'object' || Array.isArray(internalOptions)) {
    return undefined;
  }
  const transaction = internalOptions as Record<string, unknown>;
  if (typeof transaction.state !== 'string' || transaction.state.length === 0) {
    return undefined;
  }
  const options: LoginPageInternalOptions = {
    ...transaction,
    state: transaction.state,
    nonce: optionalString(transaction.nonce),
    code_challenge: optionalString(transaction.code_challenge),
    _csrf: optionalString(transaction._csrf),
  };
  return { auth0Domain, auth0Tenant, callbackURL, clientID, internalOptions: options };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/* ------------------------------------------------------------------------------------------------
 * HTML form parsing (no dependency, no DOM)
 * ---------------------------------------------------------------------------------------------- */

interface ParsedForm {
  action: string;
  method: 'POST' | 'GET';
  fields: Record<string, string>;
}

/**
 * Finds the first form with an action attribute and returns its hidden inputs by name.
 * Field names are never hard-coded; Auth0 may add or rename them.
 */
export function parseForm(html: string): ParsedForm | undefined {
  const formPattern = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let match: RegExpExecArray | null;
  while ((match = formPattern.exec(html)) !== null) {
    const attributes = parseAttributes(match[1] ?? '');
    const action = attributes.action;
    if (action === undefined || action.length === 0) {
      continue;
    }
    const fields: Record<string, string> = {};
    const inputPattern = /<input\b([^>]*)\/?>/gi;
    let inputMatch: RegExpExecArray | null;
    while ((inputMatch = inputPattern.exec(match[2] ?? '')) !== null) {
      const input = parseAttributes(inputMatch[1] ?? '');
      const type = (input.type ?? 'text').toLowerCase();
      if (type !== 'hidden' || input.name === undefined) {
        continue;
      }
      fields[input.name] = input.value ?? '';
    }
    const method = (attributes.method ?? 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
    return { action, method, fields };
  }
  return undefined;
}

function parseAttributes(source: string): Record<string, string> {
  const result: Record<string, string> = {};
  const pattern = /([^\s=/>"']+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const name = (match[1] ?? '').toLowerCase();
    if (name.length === 0) {
      continue;
    }
    result[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return result;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
  nbsp: ' ',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return String.fromCodePoint(parseInt(entity.slice(2), 16));
    }
    if (entity.startsWith('#')) {
      return String.fromCodePoint(parseInt(entity.slice(1), 10));
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? whole;
  });
}

/* ------------------------------------------------------------------------------------------------
 * Requests with cookies and manual redirects
 * ---------------------------------------------------------------------------------------------- */

interface RequestInitLite {
  method: string;
  headers?: Record<string, string>;
  body?: string;
}

async function request(fetchImpl: FetchImpl, jar: CookieJar, url: string, init: RequestInitLite, stage: AuthStage): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const cookie = jar.header(new URL(url));
  if (cookie !== undefined) {
    headers.cookie = cookie;
  }
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: init.method,
      headers,
      body: init.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(PELOTON_AUTH.loginTimeoutMs),
    });
  } catch {
    throw new AuthError(stage);
  }
  jar.store(new URL(url), response);
  return response;
}

/** The response body, or AuthError at the stage when the connection fails or times out while it is read. */
async function readBody(response: Response, stage: AuthStage): Promise<string> {
  try {
    return await response.text();
  } catch {
    throw new AuthError(stage);
  }
}

type FollowResult =
  | { kind: 'page'; status: number; body: string; url: string; retryAfter: string | null }
  | { kind: 'redirect_uri'; status: number; location: string };

/**
 * Sends the request, then follows every 3xx redirect on any host until one points at the
 * registered redirect URI, which is returned without being followed. Each hop is a plain GET
 * carrying only the cookies the jar holds for that hop's host; the body of the first request is
 * never resent. A 3xx without a Location, or a chain longer than MAX_REDIRECTS, is AuthError at
 * the given stage. Any non-3xx response before the redirect URI is returned as a page.
 */
async function followRedirects(
  fetchImpl: FetchImpl,
  jar: CookieJar,
  startUrl: string,
  init: RequestInitLite,
  stage: AuthStage,
): Promise<FollowResult> {
  let url = startUrl;
  let current: RequestInitLite = init;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await request(fetchImpl, jar, url, current, stage);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.text().catch(() => undefined);
      if (location === null) {
        throw new AuthError(stage, response.status);
      }
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new AuthError(stage, response.status);
      }
      if (isRedirectUri(next)) {
        return { kind: 'redirect_uri', status: response.status, location: next.toString() };
      }
      url = next.toString();
      current = { method: 'GET', headers: { accept: 'text/html' } };
      continue;
    }
    const body = await readBody(response, stage);
    return { kind: 'page', status: response.status, body, url, retryAfter: response.headers.get('retry-after') };
  }
  throw new AuthError(stage);
}

/** True when url is the registered redirect URI: same scheme, host, and path (trailing slash optional); the query is ignored. */
function isRedirectUri(url: URL): boolean {
  return url.protocol === REDIRECT.protocol
    && url.hostname.toLowerCase() === REDIRECT.hostname
    && (url.pathname.replace(/\/+$/, '') || '/') === REDIRECT.pathname;
}

/* ------------------------------------------------------------------------------------------------
 * Cookie jar: cookies keyed by host, then name. Each host in the redirect chain (auth.onepeloton.com,
 * auth-orca.onepeloton.com) gets back only what it set, unless a Domain attribute covers more.
 * Path and Secure are honoured; HttpOnly and SameSite do not apply to a non-browser client.
 * ---------------------------------------------------------------------------------------------- */

interface StoredCookie {
  value: string;
  path: string;
  secure: boolean;
}

export class CookieJar {
  private readonly cookies = new Map<string, Map<string, StoredCookie>>();

  /** Collects every Set-Cookie header from a response for the request host. */
  store(url: URL, response: Response): void {
    for (const line of setCookieLines(response.headers)) {
      this.storeLine(url, line);
    }
  }

  /** Stores one Set-Cookie header line. */
  storeLine(url: URL, line: string): void {
    const parts = line.split(';').map((part) => part.trim());
    const first = parts.shift();
    if (first === undefined) {
      return;
    }
    const eq = first.indexOf('=');
    if (eq <= 0) {
      return;
    }
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    let domain = url.hostname.toLowerCase();
    let path = defaultPath(url.pathname);
    let secure = false;
    let expired = false;
    for (const part of parts) {
      const [rawKey, ...rest] = part.split('=');
      const key = (rawKey ?? '').trim().toLowerCase();
      const attributeValue = rest.join('=').trim();
      if (key === 'domain' && attributeValue.length > 0) {
        const candidate = attributeValue.replace(/^\./, '').toLowerCase();
        if (domainMatches(url.hostname.toLowerCase(), candidate)) {
          domain = candidate;
        }
      } else if (key === 'path' && attributeValue.startsWith('/')) {
        path = attributeValue;
      } else if (key === 'secure') {
        secure = true;
      } else if (key === 'max-age') {
        const seconds = Number(attributeValue);
        if (Number.isFinite(seconds) && seconds <= 0) {
          expired = true;
        }
      } else if (key === 'expires') {
        const when = Date.parse(attributeValue);
        if (!Number.isNaN(when) && when <= Date.UTC(1971, 0, 1)) {
          expired = true;
        }
      }
    }
    const bucket = this.cookies.get(domain) ?? new Map<string, StoredCookie>();
    if (expired) {
      bucket.delete(name);
    } else {
      bucket.set(name, { value, path, secure });
    }
    this.cookies.set(domain, bucket);
  }

  /** Builds the Cookie header for a request to url, or undefined when nothing matches. */
  header(url: URL): string | undefined {
    const pairs: string[] = [];
    const host = url.hostname.toLowerCase();
    for (const [domain, bucket] of this.cookies) {
      if (!domainMatches(host, domain)) {
        continue;
      }
      for (const [name, cookie] of bucket) {
        if (cookie.secure && url.protocol !== 'https:') {
          continue;
        }
        if (!pathMatches(url.pathname, cookie.path)) {
          continue;
        }
        pairs.push(`${name}=${cookie.value}`);
      }
    }
    return pairs.length === 0 ? undefined : pairs.join('; ');
  }

  /** Reads one cookie value that would be sent to url. */
  get(url: URL, name: string): string | undefined {
    const host = url.hostname.toLowerCase();
    for (const [domain, bucket] of this.cookies) {
      if (domainMatches(host, domain) && bucket.has(name)) {
        return bucket.get(name)?.value;
      }
    }
    return undefined;
  }
}

function setCookieLines(headers: Headers): string[] {
  const withGetter = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetter.getSetCookie === 'function') {
    return withGetter.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single === null ? [] : [single];
}

function domainMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function defaultPath(pathname: string): string {
  const cut = pathname.lastIndexOf('/');
  return cut <= 0 ? '/' : pathname.slice(0, cut);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) {
    return true;
  }
  if (!requestPath.startsWith(cookiePath)) {
    return false;
  }
  return cookiePath.endsWith('/') || requestPath.charAt(cookiePath.length) === '/';
}

/* ------------------------------------------------------------------------------------------------
 * Debug dump: numbered HTML responses with every form value redacted. Never token responses.
 * ---------------------------------------------------------------------------------------------- */

class DebugDump {
  private counter = 0;

  constructor(private readonly directory: string | undefined) {}

  async write(name: string, body: string): Promise<void> {
    if (this.directory === undefined) {
      return;
    }
    this.counter += 1;
    const fileName = `${String(this.counter).padStart(2, '0')}-${name}.html`;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFile(join(this.directory, fileName), redactFormValues(body), { mode: 0o600 });
  }
}

/** Replaces every value attribute inside input tags and every input's text content with a marker. */
export function redactFormValues(html: string): string {
  return html.replace(/<input\b[^>]*>/gi, (tag) => tag.replace(/\bvalue\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)/gi, 'value="redacted"'));
}
