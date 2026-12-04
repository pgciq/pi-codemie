// Auth flows: the SSO callback server, login, the stored credential records,
// and the OAuth block the extension registers (login and the refresh branches
// that never open a browser).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { dirname } from "node:path";
import { beforeEach, describe, test } from "node:test";
import type { TestContext } from "node:test";
import {
  performLogin,
  persistSession,
  readStoredOauth,
  waitForSsoCallback,
  writeStoredOauth,
} from "../extensions/codemie.ts";
import {
  captureConsole,
  clearCodemieEnv,
  flush,
  jsonResponse,
  makeCredential,
  makeJwt,
  NOW,
  paths,
  resetHome,
  routeFetch,
  startExtension,
} from "./helpers.ts";
import type { TimerApi } from "./helpers.ts";

const MINUTE = 60 * 1000;
const API = "https://codemie.test/code-assistant-api";
const DEFAULT_API = "https://codemie.lab.epam.com/code-assistant-api";

/** Base64 token in the shape CodeMie's SSO page sends to the callback server. */
function encodeToken(token: unknown): string {
  return encodeURIComponent(Buffer.from(JSON.stringify(token)).toString("base64"));
}

/** Call the extension's loopback server the way the browser would. */
function callBack(loginUrl: string, query: string): Promise<{ status: number; body: string; type: string }> {
  const port = Number(/\/v1\/auth\/login\/(\d+)$/.exec(loginUrl)?.[1]);
  return new Promise((resolve, reject) => {
    get({ host: "127.0.0.1", port, path: `/?${query}`, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, type: String(res.headers["content-type"]) }));
    }).on("error", reject);
  });
}

function writeAuthFile(data: unknown): void {
  mkdirSync(dirname(paths.auth()), { recursive: true });
  writeFileSync(paths.auth(), JSON.stringify(data));
}

function readAuthFile(): Record<string, any> {
  return JSON.parse(readFileSync(paths.auth(), "utf8"));
}

describe("waitForSsoCallback", () => {
  beforeEach(resetHome);

  for (const param of ["token", "auth", "data"]) {
    test(`resolves with the decoded ?${param}= payload`, async (t) => {
      const errors = captureConsole(t, "error");
      const token = { cookies: { _oauth2_proxy: "p" } };
      let reply: Promise<{ status: number; body: string; type: string }> | undefined;
      const result = await waitForSsoCallback("https://codemie.test/code-assistant-api/", ({ url }: { url: string }) => {
        assert.match(url, /^https:\/\/codemie\.test\/code-assistant-api\/v1\/auth\/login\/\d+$/);
        reply = callBack(url, `${param}=${encodeToken(token)}`);
      });
      assert.deepEqual(result, token);
      const response = await reply!;
      assert.equal(response.status, 200);
      assert.match(response.type, /^text\/html/);
      assert.match(response.body, /Authentication Successful/);
      assert.match(errors[0], /Opening browser for SSO login/);
    });
  }

  test("rejects with HTTP 400 when the token is missing", async (t) => {
    captureConsole(t, "error");
    let reply: Promise<{ status: number; body: string }> | undefined;
    const login = waitForSsoCallback(API, ({ url }: { url: string }) => {
      reply = callBack(url, "other=1");
    });
    await assert.rejects(login, /Missing token parameter in OAuth callback/);
    const response = await reply!;
    assert.equal(response.status, 400);
    assert.equal(response.body, "CodeMie authentication failed: Missing token parameter in OAuth callback");
  });

  test("rejects with HTTP 400 when the token has no cookies", async (t) => {
    captureConsole(t, "error");
    let reply: Promise<{ status: number; body: string }> | undefined;
    const login = waitForSsoCallback(API, ({ url }: { url: string }) => {
      reply = callBack(url, `token=${encodeToken({ tokens: {} })}`);
    });
    await assert.rejects(login, /Token missing cookies field/);
    assert.equal((await reply!).status, 400);
  });

  test("rejects after 120 seconds without a callback", async (t) => {
    captureConsole(t, "error");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let opened = false;
    const login = waitForSsoCallback(API, () => {
      opened = true;
    });
    while (!opened) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(119_999);
    t.mock.timers.tick(1);
    await assert.rejects(login, /SSO login timed out after 120s/);
  });
});

describe("performLogin", () => {
  beforeEach(resetHome);

  test("keeps the refresh token and endpoint and honours expires_in", async (t) => {
    captureConsole(t, "error");
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const { calls } = routeFetch(t, [
      { url: `${API}/config.js`, respond: () => new Response('VITE_API_URL: "https://api.test/code-assistant-api"') },
    ]);
    const token = {
      cookies: { _oauth2_proxy: "p", codemie_access_token: "jwt" },
      tokens: { access_token: "acc", refresh_token: "r", refresh_endpoint: "/oauth/token", expires_in: 600 },
    };
    const credential = await performLogin(API, ({ url }: { url: string }) => {
      void callBack(url, `token=${encodeToken(token)}`);
    });
    assert.equal(calls[0].headers.cookie, "_oauth2_proxy=p;codemie_access_token=jwt");
    assert.equal(credential.apiUrl, "https://api.test/code-assistant-api");
    assert.equal(credential.access, "acc");
    assert.equal(credential.expires, NOW + 600 * 1000);
    assert.deepEqual(JSON.parse(credential.refresh), {
      refreshToken: "r",
      refreshEndpoint: "/oauth/token",
      cookies: token.cookies,
      apiUrl: "https://api.test/code-assistant-api",
    });
  });

  test("a cookie-only callback uses the cookie string and the recheck deadline", async (t) => {
    captureConsole(t, "error");
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    routeFetch(t, [{ url: `${API}/config.js`, respond: () => new Response("") }]);
    const credential = await performLogin(API, ({ url }: { url: string }) => {
      void callBack(url, `token=${encodeToken({ cookies: { _oauth2_proxy: "p" }, refreshToken: "r", tokenEndpoint: "/t" })}`);
    });
    assert.equal(credential.apiUrl, API);
    assert.equal(credential.access, "_oauth2_proxy=p");
    assert.equal(credential.expires, NOW + 15 * MINUTE);
    const state = JSON.parse(credential.refresh);
    assert.equal(state.refreshToken, "r");
    assert.equal(state.refreshEndpoint, "/t");
  });
});

describe("stored credentials", () => {
  beforeEach(resetHome);

  test("writeStoredOauth writes the same record to both provider ids and keeps others", () => {
    // fix_auth_file_unlocked_writes moves this write under pi's file lock;
    // these tests assert the stored records, not how the file is written.
    writeAuthFile({ openai: { type: "api_key", key: "k" } });
    const credential = makeCredential({ cookies: { _oauth2_proxy: "p" }, expires: 123 });
    writeStoredOauth(credential);
    const data = readAuthFile();
    const record = { type: "oauth", refresh: credential.refresh, access: credential.access, expires: 123 };
    assert.deepEqual(data.codemie, record);
    assert.deepEqual(data["codemie-cli"], record);
    assert.deepEqual(data.openai, { type: "api_key", key: "k" });
    if (process.platform !== "win32") assert.equal(statSync(paths.auth()).mode & 0o777, 0o600);
  });

  test("writeStoredOauth creates the file when there is none", () => {
    mkdirSync(dirname(paths.auth()), { recursive: true });
    writeStoredOauth(makeCredential({ expires: 1 }));
    assert.deepEqual(Object.keys(readAuthFile()).sort(), ["codemie", "codemie-cli"]);
  });

  test("writeStoredOauth reports a failed write instead of throwing", (t) => {
    const errors = captureConsole(t, "error");
    writeStoredOauth(makeCredential());
    assert.match(errors[0], /Could not persist credentials to .*auth\.json/);
  });

  test("readStoredOauth round-trips and adds apiUrl", () => {
    mkdirSync(dirname(paths.auth()), { recursive: true });
    const credential = makeCredential({ cookies: { _oauth2_proxy: "p" }, expires: 5 });
    writeStoredOauth(credential);
    assert.deepEqual(readStoredOauth(), { type: "oauth", refresh: credential.refresh, access: credential.access, expires: 5, apiUrl: API });
  });

  test("readStoredOauth picks the newer of the two provider records", () => {
    writeAuthFile({
      codemie: { type: "oauth", access: "old", refresh: "{}", expires: 10 },
      "codemie-cli": { type: "oauth", access: "new", refresh: "{}", expires: 20 },
    });
    assert.equal(readStoredOauth()?.access, "new");
  });

  test("readStoredOauth tolerates a malformed refresh record", () => {
    writeAuthFile({ codemie: { type: "oauth", access: "a", refresh: "{bad", expires: 5 } });
    const stored = readStoredOauth();
    assert.equal(stored?.access, "a");
    assert.equal(stored?.apiUrl, undefined);
  });

  test("readStoredOauth ignores other record types and unreadable files", () => {
    assert.equal(readStoredOauth(), undefined);
    writeAuthFile({ codemie: { type: "api_key", access: "a", refresh: "{}" }, "codemie-cli": { type: "oauth", refresh: "{}" } });
    assert.equal(readStoredOauth(), undefined);
    writeFileSync(paths.auth(), "{corrupt");
    assert.equal(readStoredOauth(), undefined);
  });

  test("persistSession writes the cookie file and CODEMIE_SESSION_COOKIE", (t) => {
    t.after(clearCodemieEnv);
    mkdirSync(dirname(paths.auth()), { recursive: true });
    persistSession(makeCredential({ cookies: { _oauth2_proxy: "p", codemie_access_token: "j" }, expires: 1 }));
    assert.equal(readFileSync(paths.cookie(), "utf8"), "_oauth2_proxy=p;codemie_access_token=j");
    assert.equal(process.env.CODEMIE_SESSION_COOKIE, "_oauth2_proxy=p;codemie_access_token=j");
    assert.equal(readAuthFile().codemie.expires, 1);
    if (process.platform !== "win32") assert.equal(statSync(paths.cookie()).mode & 0o777, 0o600);
  });

  test("persistSession reports a failed cookie write instead of throwing", (t) => {
    t.after(clearCodemieEnv);
    const errors = captureConsole(t, "error");
    persistSession(makeCredential({ cookies: { _oauth2_proxy: "p" } }));
    assert.equal(errors.length, 2);
    assert.match(errors[1], /Could not write cookie file .*codemie-cookie\.txt/);
  });
});

/** Load the extension in OAuth mode (no env auth) and return its shared OAuth block. */
function startOauth(t: TestContext, options: Parameters<typeof startExtension>[1] = {}) {
  const { pi, errors } = startExtension(t, options);
  const oauth = pi.providers.get("codemie")!.oauth;
  assert.equal(pi.providers.get("codemie-cli")!.oauth, oauth);
  return { pi, oauth, errors };
}

/** Discovery routes that answer with an empty catalog, so no re-registration follows. */
const emptyDiscovery = [{ url: /\/v1\/llm_models\?include_all=true$/, respond: () => jsonResponse([]) }];

describe("OAuth block login()", () => {
  test("uses the prompted base URL and stores the session", async (t) => {
    const { pi, oauth } = startOauth(t);
    const { calls } = routeFetch(t, [
      { url: "https://custom.test/code-assistant-api/config.js", respond: () => new Response('VITE_API_URL: "https://api.custom.test/code-assistant-api"') },
      { url: "https://api.custom.test/code-assistant-api/v1/llm_models?include_all=true", respond: () => jsonResponse([{ deployment_name: "gpt-4.1" }]) },
      { url: "https://api.custom.test/code-assistant-api/v1/user", respond: () => jsonResponse({ username: "user@example.com" }) },
    ]);
    const prompts: string[] = [];
    const result = await oauth.login({
      onPrompt: async ({ message }: { message: string }) => {
        prompts.push(message);
        return "  https://custom.test  ";
      },
      onAuth: ({ url }: { url: string }) => {
        assert.match(url, /^https:\/\/custom\.test\/code-assistant-api\/v1\/auth\/login\/\d+$/);
        void callBack(url, `token=${encodeToken({ cookies: { _oauth2_proxy: "p" } })}`);
      },
    });
    await flush();

    assert.deepEqual(prompts, ["CodeMie URL (Enter = https://codemie.lab.epam.com):"]);
    assert.deepEqual(Object.keys(result).sort(), ["access", "expires", "refresh"]);
    assert.equal(JSON.parse(result.refresh).apiUrl, "https://api.custom.test/code-assistant-api");
    assert.equal(readAuthFile().codemie.access, "_oauth2_proxy=p");
    assert.equal(process.env.CODEMIE_SESSION_COOKIE, "_oauth2_proxy=p");
    assert.equal(calls.length, 3);
    // Discovery after login re-registers at the new API URL with the project header.
    assert.equal(pi.providers.get("codemie")!.baseUrl, "https://api.custom.test/code-assistant-api/v1");
    assert.equal(pi.providers.get("codemie-cli")!.headers["X-CodeMie-Project"], "user@example.com");
    assert.equal(oauth.getApiKey({ access: "a" }), "a");
  });

  test("an empty answer or a failed prompt keeps the default instance", async (t) => {
    const { oauth } = startOauth(t);
    const { calls } = routeFetch(t, [{ url: `${DEFAULT_API}/config.js`, respond: () => new Response("") }, ...emptyDiscovery]);
    const onAuth = ({ url }: { url: string }) => {
      assert.ok(url.startsWith(`${DEFAULT_API}/v1/auth/login/`));
      void callBack(url, `token=${encodeToken({ cookies: { _oauth2_proxy: "p" } })}`);
    };
    await oauth.login({ onPrompt: async () => "   ", onAuth });
    await oauth.login({
      onPrompt: async () => {
        throw new Error("no prompt in this mode");
      },
      onAuth,
    });
    await flush();
    assert.equal(calls.filter((c) => c.url.endsWith("/config.js")).length, 2);
  });

  test("CODEMIE_BASE_URL skips the prompt", async (t) => {
    const { oauth } = startOauth(t, { env: { CODEMIE_BASE_URL: "https://env.test" } });
    routeFetch(t, [{ url: "https://env.test/code-assistant-api/config.js", respond: () => new Response("") }, ...emptyDiscovery]);
    let prompted = false;
    await oauth.login({
      onPrompt: async () => {
        prompted = true;
        return "https://ignored.test";
      },
      onAuth: ({ url }: { url: string }) => void callBack(url, `token=${encodeToken({ cookies: { _oauth2_proxy: "p" } })}`),
    });
    await flush();
    assert.equal(prompted, false);
  });
});

describe("OAuth block refreshToken()", () => {
  const withDate: TimerApi[] = ["setTimeout", "setInterval", "Date"];
  const due = (extra: Parameters<typeof makeCredential>[0] = {}) =>
    makeCredential({ cookies: { _oauth2_proxy: "old" }, expires: NOW - MINUTE, ...extra });

  test("returns the stored credential when no refresh is due", async (t) => {
    const fresh = makeCredential({ cookies: { _oauth2_proxy: "p" }, expires: NOW + 60 * MINUTE });
    const { oauth } = startOauth(t, { stored: fresh, apis: withDate });
    routeFetch(t, []);
    const stale = makeCredential({ cookies: { _oauth2_proxy: "stale" }, expires: NOW - 60 * MINUTE });
    const result = await oauth.refreshToken(stale);
    assert.equal(result.access, fresh.access);
    assert.equal(result.expires, fresh.expires);
  });

  test("uses the refresh endpoint first", async (t) => {
    const stored = due({ state: { refreshToken: "r", refreshEndpoint: "/oauth/token" } });
    const { oauth } = startOauth(t, { stored, apis: withDate });
    const { calls } = routeFetch(t, [
      { method: "POST", url: "https://codemie.test/oauth/token", respond: () => jsonResponse({ access_token: "new", expires_in: 300 }) },
      ...emptyDiscovery,
    ]);
    const result = await oauth.refreshToken(stored);
    await flush();
    assert.equal(result.access, "new");
    assert.equal(result.expires, NOW + 300 * 1000);
    assert.equal(readAuthFile()["codemie-cli"].access, "new");
    assert.deepEqual(calls.map((c) => c.method), ["POST", "GET"]);
  });

  test("a valid cookie probe extends the session and keeps the rotated cookie", async (t) => {
    const expiredJwt = makeJwt(NOW / 1000 - 3600);
    const stored = due({ cookies: { _oauth2_proxy: "old", codemie_access_token: expiredJwt } });
    const { oauth, errors } = startOauth(t, { stored, apis: withDate });
    routeFetch(t, [
      { url: `${API}/v1/user`, respond: () => jsonResponse({ username: "u" }, { headers: [["set-cookie", "_oauth2_proxy=rotated; Path=/"]] }) },
      ...emptyDiscovery,
    ]);
    const result = await oauth.refreshToken(stored);
    await flush();
    assert.equal(result.expires, NOW + 15 * MINUTE);
    assert.equal(result.apiUrl, API);
    assert.equal(JSON.parse(result.refresh).cookies._oauth2_proxy, "rotated");
    assert.equal(process.env.CODEMIE_SESSION_COOKIE, `_oauth2_proxy=rotated;codemie_access_token=${expiredJwt}`);
    assert.ok(errors.some((line) => /JWT expired; checking the SSO cookie/.test(line)));
  });

  test("an inconclusive probe keeps working with the current cookie", async (t) => {
    const stored = due();
    const { oauth } = startOauth(t, { stored, apis: withDate });
    routeFetch(t, [{ url: `${API}/v1/user`, respond: () => new Response(null, { status: 503 }) }, ...emptyDiscovery]);
    const result = await oauth.refreshToken(stored);
    await flush();
    assert.equal(JSON.parse(result.refresh).cookies._oauth2_proxy, "old");
    assert.equal(result.expires, NOW + 15 * MINUTE);
  });

  test("two concurrent refreshes share one probe", async (t) => {
    const stored = due();
    const { oauth } = startOauth(t, { stored, apis: withDate });
    const { calls } = routeFetch(t, [{ url: `${API}/v1/user`, respond: () => jsonResponse({ username: "u" }) }, ...emptyDiscovery]);
    const [first, second] = await Promise.all([oauth.refreshToken(stored), oauth.refreshToken(stored)]);
    await flush();
    assert.equal(first, second);
    assert.equal(calls.filter((c) => c.url.endsWith("/v1/user")).length, 1);
  });

  test("an aborted signal rejects before any request", async (t) => {
    const { oauth } = startOauth(t, { stored: due(), apis: withDate });
    routeFetch(t, []);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await assert.rejects(oauth.refreshToken(due(), controller.signal), /cancelled/);
  });
});
