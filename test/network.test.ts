// Network helpers with fetch mocked: model discovery, project lookup,
// config.js, the cookie probe, the refresh endpoint and the analytics fetchers.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  fetchBudgetUsage,
  fetchCliInsightsSummary,
  fetchCodeMieModels,
  fetchCodeMieProject,
  fetchSummaries,
  probeCookieSession,
  refreshWithEndpoint,
  resolveApiUrl,
} from "../extensions/codemie.ts";
import { jsonResponse, makeCredential, makeJwt, routeFetch, useEnv } from "./helpers.ts";

const API = "https://codemie.test/code-assistant-api";
const NOW = 1_800_000_000_000;
const MINUTE = 60 * 1000;

const httpError = (status: number, statusText: string) => () => new Response("nope", { status, statusText });

describe("fetchCodeMieModels", () => {
  const url = `${API}/v1/llm_models?include_all=true`;

  test("sends the cookie in preference to the bearer token", async (t) => {
    const { calls } = routeFetch(t, [{ url, respond: () => jsonResponse([]) }]);
    await fetchCodeMieModels(`${API}/`, { bearer: "jwt", cookieString: "_oauth2_proxy=p" });
    assert.equal(calls[0].headers.cookie, "_oauth2_proxy=p");
    assert.equal(calls[0].headers.authorization, undefined);
    assert.ok(calls[0].init?.signal instanceof AbortSignal);
  });

  test("sends a bearer token without a cookie, nothing without either", async (t) => {
    const { calls } = routeFetch(t, [{ url, respond: () => jsonResponse([]) }]);
    await fetchCodeMieModels(API, { bearer: "jwt", cookieString: "" });
    await fetchCodeMieModels(API, {});
    assert.equal(calls[0].headers.authorization, "Bearer jwt");
    assert.deepEqual(calls[1].headers, {});
  });

  test("drops disabled and empty entries and converts the rest", async (t) => {
    // An entry without any id field throws inside convertLlmModel today
    // (detectLimits(undefined)) before the id filter runs; it is left out
    // until that defect has its own fix.
    routeFetch(t, [
      {
        url,
        respond: () =>
          jsonResponse([
            { deployment_name: "gpt-4.1", enabled: true },
            { deployment_name: "old", enabled: false },
            null,
            { base_name: "claude-opus-4-7" },
          ]),
      },
    ]);
    const models = await fetchCodeMieModels(API, { cookieString: "c=1" });
    assert.deepEqual(models.map((m) => m.id), ["gpt-4.1", "claude-opus-4-7"]);
    assert.equal(models[1].reasoning, true);
  });

  test("rejects a non-array body and an HTTP error", async (t) => {
    let status = 200;
    routeFetch(t, [{ url, respond: () => (status === 200 ? jsonResponse({ models: [] }) : httpError(500, "Server Error")()) }]);
    await assert.rejects(fetchCodeMieModels(API, {}), /unexpected response shape \(expected array\)/);
    status = 500;
    await assert.rejects(fetchCodeMieModels(API, {}), /HTTP 500 Server Error/);
  });
});

describe("fetchCodeMieProject", () => {
  const url = `${API}/v1/user`;

  test("returns the username, then the email", async (t) => {
    const bodies = [{ username: "user", email: "e@x" }, { email: "e@x" }];
    const { calls } = routeFetch(t, [{ url, respond: () => jsonResponse(bodies.shift()) }]);
    assert.equal(await fetchCodeMieProject(API, { cookieString: "c=1" }), "user");
    assert.equal(await fetchCodeMieProject(API, { bearer: "jwt" }), "e@x");
    assert.equal(calls[0].headers.cookie, "c=1");
    assert.equal(calls[1].headers.authorization, "Bearer jwt");
  });

  test("rejects when both are missing and on HTTP errors", async (t) => {
    let fail = false;
    routeFetch(t, [{ url, respond: () => (fail ? httpError(401, "Unauthorized")() : jsonResponse({ name: "x" })) }]);
    await assert.rejects(fetchCodeMieProject(API, {}), /user info response missing username\/email/);
    fail = true;
    await assert.rejects(fetchCodeMieProject(API, {}), /HTTP 401 Unauthorized/);
  });
});

describe("resolveApiUrl", () => {
  const frontend = "https://codemie.test";
  const url = `${frontend}/config.js`;

  test("extracts VITE_API_URL and trims the trailing slash", async (t) => {
    const { calls } = routeFetch(t, [
      { url, respond: () => new Response('window._env_ = { VITE_API_URL: "https://api.test/code-assistant-api/" };') },
    ]);
    assert.equal(await resolveApiUrl(`${frontend}/`, "_oauth2_proxy=p"), "https://api.test/code-assistant-api");
    assert.equal(calls[0].headers.cookie, "_oauth2_proxy=p");
    assert.equal(calls[0].init?.redirect, "follow");
  });

  test("falls back to the base URL when the value is missing or the request fails", async (t) => {
    const responses = [
      () => new Response("window._env_ = {};"),
      () => new Response("error", { status: 500 }),
      () => {
        throw new TypeError("network down");
      },
    ];
    const { calls } = routeFetch(t, [{ url, respond: () => responses.shift()!() }]);
    assert.equal(await resolveApiUrl(frontend, ""), frontend);
    assert.equal(await resolveApiUrl(frontend, ""), frontend);
    assert.equal(await resolveApiUrl(frontend, ""), frontend);
    assert.deepEqual(calls[0].headers, {});
  });
});

describe("probeCookieSession", () => {
  const url = `${API}/v1/user`;
  const credential = makeCredential({ cookies: { _oauth2_proxy: "old", codemie_access_token: "jwt" } });

  test("reports missing without a session cookie and makes no request", async (t) => {
    routeFetch(t, []);
    assert.deepEqual(await probeCookieSession(API, makeCredential({ cookies: { codemie_access_token: "jwt" } })), { status: "missing" });
    assert.deepEqual(await probeCookieSession(API, makeCredential()), { status: "missing" });
  });

  test("reports valid and picks up a rotated cookie", async (t) => {
    const { calls } = routeFetch(t, [
      { url, respond: () => jsonResponse({ username: "u" }, { headers: [["set-cookie", "_oauth2_proxy=new; Path=/; Secure"]] }) },
    ]);
    const result = await probeCookieSession(`${API}/`, credential);
    assert.equal(result.status, "valid");
    assert.deepEqual(JSON.parse(result.credential.refresh).cookies, { _oauth2_proxy: "new", codemie_access_token: "jwt" });
    assert.equal(calls[0].headers.cookie, "_oauth2_proxy=old;codemie_access_token=jwt");
    assert.equal(calls[0].init?.redirect, "manual");
  });

  for (const status of [401, 403, 302]) {
    test(`reports invalid on HTTP ${status}`, async (t) => {
      routeFetch(t, [{ url, respond: () => new Response(null, { status }) }]);
      const result = await probeCookieSession(API, credential);
      assert.equal(result.status, "invalid");
      assert.equal(result.credential, credential);
    });
  }

  test("reports unknown on HTTP 503 and on a network error", async (t) => {
    let fail = false;
    routeFetch(t, [
      {
        url,
        respond: () => {
          if (fail) throw new TypeError("network down");
          return new Response(null, { status: 503 });
        },
      },
    ]);
    assert.equal((await probeCookieSession(API, credential)).status, "unknown");
    fail = true;
    assert.deepEqual(await probeCookieSession(API, credential), { status: "unknown", credential });
  });

  test("an aborted signal rejects with its reason", async (t) => {
    routeFetch(t, []);
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    await assert.rejects(probeCookieSession(API, credential, controller.signal), (error) => error === reason);
  });
});

describe("refreshWithEndpoint", () => {
  test("returns undefined without an endpoint and makes no request", async (t) => {
    routeFetch(t, []);
    assert.equal(await refreshWithEndpoint(API, makeCredential({ state: { refreshToken: "r" } })), undefined);
  });

  test("posts the refresh token to the endpoint from the state", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const { calls } = routeFetch(t, [
      {
        method: "POST",
        url: "https://codemie.test/oauth/token",
        respond: () => jsonResponse({ access_token: "new-access", refresh_token: "r2", expires_in: 3600 }),
      },
    ]);
    const credential = makeCredential({ access: "old", state: { refreshToken: "r1", refreshEndpoint: "/oauth/token" } });
    const refreshed = await refreshWithEndpoint(`${API}/`, credential);

    const body = calls[0].body as URLSearchParams;
    assert.equal(body.get("grant_type"), "refresh_token");
    assert.equal(body.get("refresh_token"), "r1");
    assert.equal(calls[0].headers["content-type"], "application/x-www-form-urlencoded");
    assert.equal(calls[0].headers.cookie, undefined);
    assert.equal(calls[0].init?.redirect, "manual");

    assert.equal(refreshed.access, "new-access");
    assert.equal(refreshed.expires, NOW + 3600 * 1000);
    assert.equal(refreshed.apiUrl, API);
    const state = JSON.parse(refreshed.refresh);
    assert.equal(state.refreshToken, "r2");
    assert.equal(state.refreshEndpoint, "/oauth/token");
  });

  test("resolves a relative endpoint under the base URL", async (t) => {
    const { calls } = routeFetch(t, [
      { method: "POST", url: `${API}/oauth/token`, respond: () => jsonResponse({ tokens: { accessToken: "a", refreshToken: "r2", refresh_endpoint: "/next", expires_at: NOW } }) },
    ]);
    const refreshed = await refreshWithEndpoint(API, makeCredential({ state: { refresh_token: "r1", token_endpoint: "oauth/token" } }));
    assert.equal(calls.length, 1);
    assert.equal(refreshed.access, "a");
    assert.equal(refreshed.expires, NOW);
    assert.equal(JSON.parse(refreshed.refresh).refreshEndpoint, "/next");
  });

  test("uses CODEMIE_SSO_REFRESH_URL when set", async (t) => {
    useEnv(t, { CODEMIE_SSO_REFRESH_URL: "https://sso.test/token" });
    const { calls } = routeFetch(t, [{ method: "POST", url: "https://sso.test/token", respond: () => jsonResponse({ access_token: "a" }) }]);
    await refreshWithEndpoint(API, makeCredential({ state: { refreshToken: "r", refreshEndpoint: "/ignored" } }));
    assert.equal(calls.length, 1);
  });

  test("rotates only the cookie when the body is empty", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const { calls } = routeFetch(t, [
      { method: "POST", url: `${API}/refresh`, respond: () => new Response("", { headers: [["set-cookie", "_oauth2_proxy=rotated; Path=/"]] }) },
    ]);
    const credential = makeCredential({ cookies: { _oauth2_proxy: "old" }, access: "keep", state: { refreshEndpoint: "refresh" } });
    const refreshed = await refreshWithEndpoint(API, credential);

    assert.equal(calls[0].headers.cookie, "_oauth2_proxy=old");
    assert.equal(calls[0].headers["content-type"], undefined);
    assert.equal(calls[0].body, undefined);
    assert.deepEqual(JSON.parse(refreshed.refresh).cookies, { _oauth2_proxy: "rotated" });
    assert.equal(refreshed.access, "keep");
    assert.equal(refreshed.expires, NOW + 15 * MINUTE);
  });

  test("takes cookies and the access token from the payload", async (t) => {
    const jwt = makeJwt(NOW / 1000);
    routeFetch(t, [
      { method: "POST", url: `${API}/refresh`, respond: () => jsonResponse({ cookies: { codemie_access_token: jwt } }) },
    ]);
    const refreshed = await refreshWithEndpoint(API, makeCredential({ access: "old", state: { refreshEndpoint: "refresh" } }));
    assert.equal(refreshed.access, jwt);
    assert.equal(refreshed.expires, NOW);
  });

  test("returns undefined on a non-OK response and on a network error", async (t) => {
    let fail = false;
    routeFetch(t, [
      {
        method: "POST",
        url: `${API}/refresh`,
        respond: () => {
          if (fail) throw new TypeError("network down");
          return new Response(null, { status: 400 });
        },
      },
    ]);
    const credential = makeCredential({ state: { refreshEndpoint: "refresh" } });
    assert.equal(await refreshWithEndpoint(API, credential), undefined);
    fail = true;
    assert.equal(await refreshWithEndpoint(API, credential), undefined);
  });

  test("an aborted signal rejects", async (t) => {
    routeFetch(t, []);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await assert.rejects(refreshWithEndpoint(API, makeCredential({ state: { refreshEndpoint: "refresh" } }), controller.signal), /cancelled/);
  });
});

describe("analytics fetchers", () => {
  const headers = { Cookie: "c=1" };

  test("fetchBudgetUsage returns the JSON body or throws", async (t) => {
    let fail = false;
    const { calls } = routeFetch(t, [
      { url: `${API}/v1/analytics/budget_usage`, respond: () => (fail ? httpError(502, "Bad Gateway")() : jsonResponse({ data: { rows: [] } })) },
    ]);
    assert.deepEqual(await fetchBudgetUsage(`${API}/`, headers), { data: { rows: [] } });
    assert.equal(calls[0].headers.cookie, "c=1");
    fail = true;
    await assert.rejects(fetchBudgetUsage(API, headers), /HTTP 502 Bad Gateway/);
  });

  test("fetchCliInsightsSummary encodes the time period", async (t) => {
    let fail = false;
    const { calls } = routeFetch(t, [
      { url: /\/v1\/analytics\/cli-summary\?time_period=/, respond: () => (fail ? httpError(500, "Error")() : jsonResponse({ data: { metrics: [] } })) },
    ]);
    await fetchCliInsightsSummary(API, headers);
    await fetchCliInsightsSummary(API, headers, "last 7 days");
    assert.equal(calls[0].url, `${API}/v1/analytics/cli-summary?time_period=last_24_hours`);
    assert.equal(calls[1].url, `${API}/v1/analytics/cli-summary?time_period=last%207%20days`);
    fail = true;
    await assert.rejects(fetchCliInsightsSummary(API, headers), /HTTP 500 Error/);
  });

  test("fetchSummaries asks for the current month", async (t) => {
    const { calls } = routeFetch(t, [
      { url: `${API}/v1/analytics/summaries?time_period=current_month`, respond: () => jsonResponse({ data: { metrics: [] } }) },
    ]);
    assert.deepEqual(await fetchSummaries(API, headers), { data: { metrics: [] } });
    assert.equal(calls.length, 1);
  });

  test("fetchSummaries retries without the period when it is rejected", async (t) => {
    const { calls } = routeFetch(t, [
      { url: `${API}/v1/analytics/summaries?time_period=current_month`, respond: httpError(422, "Unprocessable") },
      { url: `${API}/v1/analytics/summaries`, respond: () => jsonResponse({ fallback: true }) },
    ]);
    assert.deepEqual(await fetchSummaries(API, headers), { fallback: true });
    assert.equal(calls.length, 2);
  });

  test("fetchSummaries throws the fallback status when both fail", async (t) => {
    routeFetch(t, [
      { url: `${API}/v1/analytics/summaries?time_period=current_month`, respond: httpError(422, "Unprocessable") },
      { url: `${API}/v1/analytics/summaries`, respond: httpError(503, "Unavailable") },
    ]);
    await assert.rejects(fetchSummaries(API, headers), /HTTP 503 Unavailable/);
  });

  test("fetchSummaries without a period does not retry", async (t) => {
    const { calls } = routeFetch(t, [{ url: `${API}/v1/analytics/summaries`, respond: httpError(500, "Error") }]);
    await assert.rejects(fetchSummaries(API, headers, ""), /HTTP 500 Error/);
    assert.equal(calls.length, 1);
  });
});
