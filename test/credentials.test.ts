// Credential helpers: JWT expiry, the state carried in `refresh`, cookie
// strings, credential creation and selection, refresh deadlines, Set-Cookie
// parsing and the abortable timeout signal.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  abortIfNeeded,
  cookieStringFromCookies,
  cookieStringFromCredential,
  createOAuthCredential,
  credentialState,
  credentialWithResponseCookies,
  decodeJwtExp,
  hasSessionCookie,
  isAccessTokenExpired,
  isRefreshDue,
  jwtExpiryFromCredential,
  pickLatestOauth,
  refreshInfoFromCredential,
  setCookiesFromResponse,
  withTimeout,
} from "../extensions/codemie.ts";
import { makeCredential, makeJwt, useEnv } from "./helpers.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60 * 1000;
const API = "https://codemie.test/code-assistant-api";

describe("decodeJwtExp", () => {
  test("returns exp in milliseconds", () => {
    assert.equal(decodeJwtExp(makeJwt(1_700_000_000)), 1_700_000_000_000);
  });

  test("returns undefined for malformed tokens", () => {
    assert.equal(decodeJwtExp("a.b"), undefined);
    assert.equal(decodeJwtExp("a.not-json.c"), undefined);
    assert.equal(decodeJwtExp(makeJwt(undefined, { sub: "user" })), undefined);
    assert.equal(decodeJwtExp(makeJwt(undefined, { exp: "soon" })), undefined);
    assert.equal(decodeJwtExp(undefined), undefined);
  });
});

describe("credentialState", () => {
  test("parses the JSON state", () => {
    assert.deepEqual(credentialState({ refresh: '{"apiUrl":"x"}' }), { apiUrl: "x" });
  });

  test("returns an empty object when missing or malformed", () => {
    assert.deepEqual(credentialState(undefined), {});
    assert.deepEqual(credentialState({}), {});
    assert.deepEqual(credentialState({ refresh: "{" }), {});
    assert.deepEqual(credentialState({ refresh: "null" }), {});
    assert.deepEqual(credentialState({ refresh: "5" }), {});
  });
});

describe("cookie strings", () => {
  test("cookieStringFromCookies skips null and undefined values", () => {
    assert.equal(cookieStringFromCookies({ a: "1", b: null, c: undefined, d: "2" }), "a=1;d=2");
    assert.equal(cookieStringFromCookies(undefined), "");
  });

  test("cookieStringFromCredential reads the cookies from the state", () => {
    assert.equal(cookieStringFromCredential(makeCredential({ cookies: { _oauth2_proxy: "p", x: "y" } })), "_oauth2_proxy=p;x=y");
    assert.equal(cookieStringFromCredential({ refresh: "{}" }), "");
  });

  test("hasSessionCookie needs a string _oauth2_proxy", () => {
    assert.equal(hasSessionCookie(makeCredential({ cookies: { _oauth2_proxy: "p" } })), true);
    assert.equal(hasSessionCookie(makeCredential({ cookies: { codemie_access_token: "j" } })), false);
    assert.equal(hasSessionCookie(undefined), false);
  });
});

describe("JWT expiry of a credential", () => {
  test("the cookie JWT wins over access", () => {
    const credential = makeCredential({ cookies: { codemie_access_token: makeJwt(100) }, access: makeJwt(200) });
    assert.equal(jwtExpiryFromCredential(credential), 100_000);
  });

  test("falls back to access", () => {
    assert.equal(jwtExpiryFromCredential(makeCredential({ access: makeJwt(200) })), 200_000);
    assert.equal(jwtExpiryFromCredential(makeCredential({ access: "opaque" })), undefined);
    assert.equal(jwtExpiryFromCredential(undefined), undefined);
  });

  test("isAccessTokenExpired applies a 5-minute margin", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const at = (ms: number) => makeCredential({ access: makeJwt((NOW + ms) / 1000) });
    assert.equal(isAccessTokenExpired(at(4 * MINUTE)), true);
    assert.equal(isAccessTokenExpired(at(5 * MINUTE)), true);
    assert.equal(isAccessTokenExpired(at(6 * MINUTE)), false);
    assert.equal(isAccessTokenExpired(makeCredential({ access: "opaque" })), false);
  });
});

describe("createOAuthCredential", () => {
  test("a session cookie caps expires at the 15-minute recheck", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const cookies = { _oauth2_proxy: "p" };
    assert.equal(createOAuthCredential({ cookies, apiUrl: API }).expires, NOW + 15 * MINUTE);
    assert.equal(createOAuthCredential({ cookies, apiUrl: API, expires: NOW + 60 * MINUTE }).expires, NOW + 15 * MINUTE);
    assert.equal(createOAuthCredential({ cookies, apiUrl: API, expires: NOW + MINUTE }).expires, NOW + MINUTE);
    assert.equal(createOAuthCredential({ cookies, apiUrl: API, expires: NOW - MINUTE }).expires, NOW + 15 * MINUTE);
  });

  test("a session cookie ignores a far JWT expiry", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const jwt = makeJwt((NOW + 24 * 60 * MINUTE) / 1000);
    const credential = createOAuthCredential({ cookies: { _oauth2_proxy: "p", codemie_access_token: jwt }, apiUrl: API });
    assert.equal(credential.expires, NOW + 15 * MINUTE);
    assert.equal(credential.access, jwt);
  });

  test("without a cookie the JWT expiry is used", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const cookieJwt = makeJwt(NOW / 1000 + 3600);
    assert.equal(createOAuthCredential({ cookies: { codemie_access_token: cookieJwt }, apiUrl: API }).expires, NOW + 3600 * 1000);
    const accessJwt = makeJwt(NOW / 1000 + 7200);
    assert.equal(createOAuthCredential({ apiUrl: API, access: accessJwt }).expires, NOW + 7200 * 1000);
  });

  test("an explicit expiry wins when there is no cookie", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const jwt = makeJwt(NOW / 1000 + 3600);
    assert.equal(createOAuthCredential({ cookies: { codemie_access_token: jwt }, apiUrl: API, expires: NOW + 5 }).expires, NOW + 5);
  });

  test("nothing known gives 24 hours and access falls back to the cookie string", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const credential = createOAuthCredential({ cookies: { foo: "bar" }, apiUrl: API, expires: Number.NaN });
    assert.equal(credential.expires, NOW + 24 * 60 * MINUTE);
    assert.equal(credential.access, "foo=bar");
    assert.equal(createOAuthCredential({ apiUrl: API }).access, "");
  });

  test("state carries the extra fields, the cookies and apiUrl", () => {
    const credential = createOAuthCredential({
      cookies: { _oauth2_proxy: "p" },
      apiUrl: API,
      access: "a",
      state: { refreshToken: "r", cookies: { stale: "x" } },
    });
    assert.deepEqual(JSON.parse(credential.refresh), { refreshToken: "r", cookies: { _oauth2_proxy: "p" }, apiUrl: API });
    assert.equal(credential.apiUrl, API);
    assert.equal(credential.access, "a");
  });
});

describe("pickLatestOauth", () => {
  test("picks the latest expiry among complete credentials", () => {
    const a = { access: "a", refresh: "{}", expires: 10 };
    const b = { access: "b", refresh: "{}", expires: 20 };
    const incomplete = { access: "c", expires: 99 };
    const noExpiry = { access: "d", refresh: "{}" };
    assert.equal(pickLatestOauth(a, [b, incomplete], undefined, null), b);
    assert.equal(pickLatestOauth(noExpiry, a), a);
    assert.equal(pickLatestOauth(a, noExpiry), a);
  });

  test("returns undefined when nothing is usable", () => {
    assert.equal(pickLatestOauth(undefined, { access: "", refresh: "{}" }), undefined);
  });
});

describe("isRefreshDue", () => {
  test("with a cookie only the probe deadline counts", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const expiredJwt = makeJwt(NOW / 1000 - 3600);
    const cookies = { _oauth2_proxy: "p", codemie_access_token: expiredJwt };
    assert.equal(isRefreshDue(makeCredential({ cookies })), true);
    assert.equal(isRefreshDue(makeCredential({ cookies, expires: NOW + 10 * MINUTE })), false);
    assert.equal(isRefreshDue(makeCredential({ cookies, expires: NOW + 4 * MINUTE })), true);
  });

  test("without a cookie an expired JWT is due", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const far = NOW + 60 * MINUTE;
    assert.equal(isRefreshDue(makeCredential({ access: makeJwt(NOW / 1000 - 1), expires: far })), true);
    assert.equal(isRefreshDue(makeCredential({ access: makeJwt(NOW / 1000 + 3600), expires: far })), false);
    assert.equal(isRefreshDue(makeCredential({ access: "opaque", expires: NOW + MINUTE })), true);
    assert.equal(isRefreshDue(makeCredential({ access: "opaque" })), true);
    assert.equal(isRefreshDue(undefined), true);
  });
});

describe("abortIfNeeded", () => {
  test("does nothing without an aborted signal", () => {
    abortIfNeeded(undefined);
    abortIfNeeded(new AbortController().signal);
  });

  test("throws the abort reason", () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    controller.abort(reason);
    assert.throws(() => abortIfNeeded(controller.signal), (error) => error === reason);
  });

  test("throws a default error when the reason is empty", () => {
    assert.throws(() => abortIfNeeded({ aborted: true }), /CodeMie authentication refresh aborted/);
  });
});

describe("setCookiesFromResponse", () => {
  test("keeps only the auth cookies and drops attributes", () => {
    const response = new Response(null, {
      headers: [
        ["set-cookie", "_oauth2_proxy=abc; Path=/; Secure; HttpOnly"],
        ["set-cookie", "codemie_access_token=jwt.value.sig; Max-Age=3600"],
        ["set-cookie", "tracking=1; Path=/"],
      ],
    });
    assert.deepEqual(setCookiesFromResponse(response), { _oauth2_proxy: "abc", codemie_access_token: "jwt.value.sig" });
  });

  test("falls back to the single set-cookie header", () => {
    const headers = { get: (name: string) => (name === "set-cookie" ? "other=1, _oauth2_proxy=zz; Path=/" : null) };
    assert.deepEqual(setCookiesFromResponse({ headers }), { _oauth2_proxy: "zz" });
    assert.deepEqual(setCookiesFromResponse({ headers: { get: () => null } }), {});
  });
});

describe("credentialWithResponseCookies", () => {
  test("returns the same credential when nothing rotated", () => {
    const credential = makeCredential({ cookies: { _oauth2_proxy: "old" } });
    assert.equal(credentialWithResponseCookies(credential, new Response(null)), credential);
  });

  test("merges rotated cookies and keeps access and apiUrl", () => {
    const credential = makeCredential({ cookies: { _oauth2_proxy: "old", other: "x" }, access: "token" });
    const response = new Response(null, { headers: [["set-cookie", "_oauth2_proxy=new; Path=/"]] });
    const updated = credentialWithResponseCookies(credential, response);
    assert.deepEqual(JSON.parse(updated.refresh).cookies, { _oauth2_proxy: "new", other: "x" });
    assert.equal(updated.access, "token");
    assert.equal(updated.apiUrl, API);
  });

  test("uses the credential apiUrl when the state has none", () => {
    const credential = { refresh: "{}", access: "a", apiUrl: "https://elsewhere" };
    const response = new Response(null, { headers: [["set-cookie", "_oauth2_proxy=new"]] });
    assert.equal(credentialWithResponseCookies(credential, response).apiUrl, "https://elsewhere");
  });
});

describe("refreshInfoFromCredential", () => {
  test("reads the refresh token and endpoint from the state", () => {
    const info = refreshInfoFromCredential(makeCredential({ state: { refreshToken: "r", refreshEndpoint: "/a" } }));
    assert.equal(info.refreshToken, "r");
    assert.equal(info.endpoint, "/a");
    assert.equal(info.state.apiUrl, API);
  });

  test("accepts the snake_case and token endpoint names in order", () => {
    assert.deepEqual(
      [
        refreshInfoFromCredential(makeCredential({ state: { refresh_token: "r2", refresh_endpoint: "/b", tokenEndpoint: "/c" } })),
        refreshInfoFromCredential(makeCredential({ state: { tokenEndpoint: "/c", token_endpoint: "/d" } })),
        refreshInfoFromCredential(makeCredential({ state: { token_endpoint: "/d" } })),
      ].map(({ refreshToken, endpoint }) => [refreshToken, endpoint]),
      [["r2", "/b"], [undefined, "/c"], [undefined, "/d"]],
    );
  });

  test("CODEMIE_SSO_REFRESH_URL overrides the state", (t) => {
    useEnv(t, { CODEMIE_SSO_REFRESH_URL: "https://sso.test/token" });
    assert.equal(refreshInfoFromCredential(makeCredential({ state: { refreshEndpoint: "/a" } })).endpoint, "https://sso.test/token");
  });
});

describe("withTimeout", () => {
  test("aborts after the delay", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const signal = withTimeout(undefined, 8000);
    t.mock.timers.tick(7999);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
  });

  test("follows an external abort", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = new AbortController();
    const signal = withTimeout(controller.signal, 8000);
    controller.abort();
    assert.equal(signal.aborted, true);
  });

  test("is aborted at once when the external signal already is", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = new AbortController();
    controller.abort();
    assert.equal(withTimeout(controller.signal, 8000).aborted, true);
  });
});
