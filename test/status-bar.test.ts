// The two budget widgets in the status bar: shown only while a model of their
// provider is active, refreshed every 10 minutes, cleared on shutdown.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { createCtx, flush, jsonResponse, routeFetch, startExtension } from "./helpers.ts";

const BUDGET = "https://codemie.lab.epam.com/code-assistant-api/v1/analytics/budget_usage";
const COOKIE_ENV = { CODEMIE_COOKIE: "_oauth2_proxy=env" };
const TEN_MINUTES = 10 * 60 * 1000;
const WEB_KEY = "codemie-usage-status";
const CLI_KEY = "codemie-cli-usage-status";
const WEB_TEXT = "<dim>\u{1F4B0} $10.00/$100.00 (10.0%)";
const CLI_TEXT = "<error>\u{1F5A5}️ $45.00/$50.00 (90.0%)";
const budget = {
  data: {
    rows: [
      { project_name: "u", current_spending: 10, budget_limit: 100 },
      { project_name: "u (cli)", current_spending: 45, budget_limit: 50 },
    ],
  },
};
const codemieModel = { provider: "codemie", id: "gpt-4.1" };
const cliModel = { provider: "codemie-cli", id: "gpt-4.1" };
const otherModel = { provider: "openai", id: "gpt-4.1" };

/**
 * Start in cookie mode with the budget endpoint answering through `respond`.
 * The startup discovery fires on the first tick; it gets an empty catalog and
 * `calls` lists only the budget requests.
 */
function start(t: TestContext, respond: () => Response | Promise<Response> = () => jsonResponse(budget), env: Record<string, string> = COOKIE_ENV) {
  const { pi } = startExtension(t, { env });
  const routed = routeFetch(t, [
    { url: BUDGET, respond },
    { url: /\/v1\/llm_models\?include_all=true$/, respond: () => jsonResponse([]) },
  ]);
  return {
    pi,
    get calls() {
      return routed.calls.filter((call) => call.url === BUDGET);
    },
  };
}

describe("status bar", () => {
  test("session_start with a codemie model shows the web widget only", async (t) => {
    const fixture = start(t);
    const { pi } = fixture;
    const ctx = createCtx("tui", pi, codemieModel);
    await pi.emit("session_start", {}, ctx);
    await flush();
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.calls[0].headers.cookie, "_oauth2_proxy=env");
    assert.deepEqual(ctx.statusCalls, [{ key: WEB_KEY, value: WEB_TEXT }]);
  });

  test("session_start with another provider shows nothing", async (t) => {
    const fixture = start(t);
    const { pi } = fixture;
    const ctx = createCtx("tui", pi, otherModel);
    await pi.emit("session_start", {}, ctx);
    await flush();
    assert.equal(fixture.calls.length, 0);
    assert.deepEqual(ctx.statusCalls, []);
  });

  test("model_select hides and shows the widgets", async (t) => {
    const fixture = start(t);
    const { pi } = fixture;
    const ctx = createCtx("tui", pi, codemieModel);
    await pi.emit("session_start", {}, ctx);
    await flush();
    await pi.emit("model_select", { model: codemieModel }, ctx);
    await pi.emit("model_select", { model: otherModel }, ctx);
    await pi.emit("model_select", { model: cliModel }, ctx);
    await flush();
    assert.deepEqual(ctx.statusCalls, [
      { key: WEB_KEY, value: WEB_TEXT },
      { key: WEB_KEY, value: undefined },
      { key: CLI_KEY, value: CLI_TEXT },
    ]);
    assert.equal(fixture.calls.length, 2);
  });

  test("refreshes the active widget every 10 minutes", async (t) => {
    const fixture = start(t);
    const { pi } = fixture;
    const ctx = createCtx("tui", pi, codemieModel);
    await pi.emit("session_start", {}, ctx);
    await flush();
    t.mock.timers.tick(TEN_MINUTES - 1);
    await flush();
    assert.equal(fixture.calls.length, 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(fixture.calls.length, 2);
    assert.equal(ctx.statusCalls.length, 2);
  });

  test("skips a refresh while one is in flight", async (t) => {
    let release: (response: Response) => void = () => {};
    const fixture = start(t, () => new Promise<Response>((resolve) => (release = resolve)));
    const { pi } = fixture;
    const ctx = createCtx("tui", pi, codemieModel);
    await pi.emit("session_start", {}, ctx);
    t.mock.timers.tick(TEN_MINUTES);
    await flush();
    assert.equal(fixture.calls.length, 1);
    release(jsonResponse(budget));
    await flush();
    assert.deepEqual(ctx.statusCalls, [{ key: WEB_KEY, value: WEB_TEXT }]);
  });

  test("a failed refresh keeps the previous status", async (t) => {
    let ok = true;
    const fixture = start(t, () => (ok ? jsonResponse(budget) : new Response("", { status: 500 })));
    const { pi } = fixture;
    const ctx = createCtx("tui", pi, codemieModel);
    await pi.emit("session_start", {}, ctx);
    await flush();
    ok = false;
    t.mock.timers.tick(TEN_MINUTES);
    await flush();
    assert.equal(fixture.calls.length, 2);
    assert.deepEqual(ctx.statusCalls, [{ key: WEB_KEY, value: WEB_TEXT }]);
  });

  test("an answer without rows leaves the status alone", async (t) => {
    const { pi } = start(t, () => jsonResponse({ data: { rows: [] } }));
    const ctx = createCtx("tui", pi, codemieModel);
    await pi.emit("session_start", {}, ctx);
    await flush();
    assert.deepEqual(ctx.statusCalls, []);
  });

  test("session_shutdown stops the refresh", async (t) => {
    const fixture = start(t);
    const { pi } = fixture;
    const ctx = createCtx("tui", pi, codemieModel);
    await pi.emit("session_start", {}, ctx);
    await flush();
    await pi.emit("session_shutdown", {}, ctx);
    await pi.emit("session_shutdown", {}, ctx);
    t.mock.timers.tick(TEN_MINUTES * 3);
    await flush();
    assert.equal(fixture.calls.length, 1);
  });

  test("a new session replaces the previous interval", async (t) => {
    const fixture = start(t);
    const { pi } = fixture;
    const ctx = createCtx("tui", pi, codemieModel);
    await pi.emit("session_start", {}, ctx);
    await flush();
    await pi.emit("session_start", {}, ctx);
    await flush();
    t.mock.timers.tick(TEN_MINUTES);
    await flush();
    assert.equal(fixture.calls.length, 3);
  });

  test("makes no request before a login", async (t) => {
    const fixture = start(t, undefined, {});
    const { pi } = fixture;
    const ctx = createCtx("tui", pi, codemieModel);
    await pi.emit("session_start", {}, ctx);
    t.mock.timers.tick(TEN_MINUTES);
    await flush();
    assert.equal(fixture.calls.length, 0);
    assert.deepEqual(ctx.statusCalls, []);
  });
});
