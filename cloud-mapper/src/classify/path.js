// URL paths (probe, monitor and ingress paths) are free text: an identity server's paths carry
// authenticator and client ids (`/authn/authentication/<id>`), a tenant router carries customer
// names. A segment is shown only when every word in it is a common path word, a version or a short
// number; any other segment is a name, tokenized on its own, so `/oauth/v2/<token>` stays readable.

// Words that say what an endpoint does, not whose it is. Lower case; matched case-insensitively.
const PATH_WORDS = new Set([
  // discovery and OAuth / OpenID Connect
  'well', 'known', 'openid', 'configuration', 'oauth', 'oauth2', 'oidc', 'token', 'tokens',
  'authorize', 'authorization', 'auth', 'authn', 'authentication', 'login', 'logout', 'signin',
  'signout', 'callback', 'userinfo', 'introspect', 'introspection', 'revoke', 'revocation', 'jwks',
  'keys', 'certs', 'session', 'sessions', 'consent', 'register', 'registration', 'device', 'code',
  'par', 'anonymous', 'assisted', 'sso', 'saml', 'saml2', 'discovery', 'federation', 'idp',
  'client', 'clients', 'user', 'users', 'account', 'accounts', 'me', 'profile', 'scim',
  // health, status and operations
  'health', 'healthz', 'livez', 'readyz', 'ready', 'live', 'liveness', 'readiness', 'alive',
  'ping', 'status', 'check', 'probe', 'heartbeat', 'metrics', 'prometheus', 'actuator', 'info',
  'version', 'stats', 'debug', 'management', 'admin', 'dev', 'portal', 'console',
  // generic web
  'api', 'apis', 'graphql', 'grpc', 'ws', 'socket', 'events', 'webhook', 'webhooks', 'hooks',
  'static', 'assets', 'public', 'index', 'html', 'css', 'js', 'json', 'xml', 'txt', 'robots',
  'favicon', 'ico', 'swagger', 'docs', 'openapi', 'ui', 'default', 'root', 'home', 'v',
  // query parameter names (their values are not common words, so they stay hidden)
  'id', 'type', 'response', 'scope', 'state', 'redirect', 'uri', 'grant', 'nonce', 'prompt',
]);

// Regex and template characters an ingress path may hold: `/api(/|$)(.*)`, `/{tenant}`.
const SYNTAX = /[()|$^*?+[\]\\{}]/g;

/** True when the segment says nothing about whose endpoint it is. */
function isCommonSegment(segment) {
  // A template placeholder names a parameter, not a value; its name can still be an id.
  const words = segment.replace(SYNTAX, ' ').split(/[^A-Za-z0-9~]+/).filter(Boolean);
  return words.every((w) => w === '~' || /^\d{1,3}$/.test(w) || /^v\d{1,2}$/i.test(w) || PATH_WORDS.has(w.toLowerCase()));
}

/**
 * The segments of a path that are names: each one goes into the dictionary on its own.
 * @param {string} path a URL path, possibly with an ingress regex or a query string
 * @returns {string[]} distinct segments, in order; empty when the whole path is common words
 */
export function namedPathSegments(path) {
  const segments = String(path).split(/[/?&=#]/).filter(Boolean);
  // The name without the regex or template syntax around it, so the token keeps the path's shape:
  // `/demobank(/|$)(.*)` becomes `/[NAME_PATH_…](/|$)(.*)`.
  const named = segments.filter((s) => !isCommonSegment(s)).map((s) => s.replace(TRIM, '')).filter(Boolean);
  return [...new Set(named)];
}

const TRIM = /^[()|$^*?+[\]\\{}]+|[()|$^*?+[\]\\{}]+$/g;

/**
 * The extra a path attr carries: the path is shown (class `safe`), and its named segments go into
 * the dictionary one by one (src/output/dictionary.js), so only they become tokens.
 * @returns {{ segments?: string[] }}
 */
export function pathSegmentsOf(path) {
  const segments = namedPathSegments(path);
  return segments.length ? { segments } : {};
}

/** A path's class as one value, where it cannot be split (a changed property's old and new value). */
export function pathClass(path) {
  return namedPathSegments(path).length ? 'internal-name' : 'safe';
}
