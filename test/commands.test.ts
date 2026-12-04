// The /codemie-prices, /codemie-capabilities and /codemie-usage commands in
// TUI (entries), UI (notify) and print (stdout) modes.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { captureConsole, createCtx, jsonResponse, routeFetch, startExtension } from "./helpers.ts";
import type { CtxMode, FakeCtx, FakePi } from "./helpers.ts";

const DEFAULT_API = "https://codemie.lab.epam.com/code-assistant-api";
const COOKIE_ENV = { CODEMIE_COOKIE: "_oauth2_proxy=env" };
const MODES: CtxMode[] = ["tui", "ui", "print"];
const CHECK = "✓";
const DASH = "—";

/** Run a command in one mode and return what the user would see. */
async function run(t: TestContext, pi: FakePi, command: string, args: string, mode: CtxMode, ctx: FakeCtx = createCtx(mode, pi)) {
  const logs = captureConsole(t, "log");
  await pi.commands.get(command)!.handler(args, ctx);
  if (mode === "tui") {
    const entry = pi.entries.at(-1);
    return { text: entry?.data.markdown as string | undefined, type: entry?.type, ctx, logs };
  }
  if (mode === "ui") {
    const note = ctx.notifications.at(-1);
    return { text: note?.message, level: note?.level, ctx, logs };
  }
  return { text: logs.at(-1), ctx, logs };
}

/** A context whose registry has no CodeMie models. */
function emptyCtx(mode: CtxMode, pi: FakePi): FakeCtx {
  const ctx = createCtx(mode, pi);
  ctx.modelRegistry = { getAvailable: () => [{ provider: "openai", id: "gpt-4.1" }] };
  return ctx;
}

describe("/codemie-prices", () => {
  for (const mode of MODES) {
    test(`shows the price table in ${mode} mode`, async (t) => {
      const { pi } = startExtension(t, { env: COOKIE_ENV });
      const out = await run(t, pi, "codemie-prices", "output desc", mode);
      assert.match(out.text!, /^# CodeMie model prices \(per 1M tokens, sorted by output desc\)/);
      if (mode === "tui") assert.equal(out.type, "codemie-prices");
      if (mode === "ui") assert.equal(out.level, "info");
    });
  }

  test("defaults to total ascending and maps context to the context window", async (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    assert.match((await run(t, pi, "codemie-prices", "", "tui")).text!, /sorted by total asc/);
    assert.match((await run(t, pi, "codemie-prices", "  context  bogus ", "tui")).text!, /sorted by contextWindow asc/);
  });

  test("lists each deployment once, from the codemie provider", async (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const text = (await run(t, pi, "codemie-prices", undefined as unknown as string, "tui")).text!;
    assert.equal(text.split("\n").filter((line) => line.startsWith("| gpt-4.1 |")).length, 1);
  });

  for (const mode of ["ui", "print"] as CtxMode[]) {
    test(`reports missing models in ${mode} mode`, async (t) => {
      const { pi } = startExtension(t, { env: COOKIE_ENV });
      const out = await run(t, pi, "codemie-prices", "", mode, emptyCtx(mode, pi));
      assert.equal(out.text, "No CodeMie models available (not authenticated yet?).");
      if (mode === "ui") assert.equal(out.level, "warning");
    });
  }

  test("completes sort keys and directions", (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const complete = pi.commands.get("codemie-prices")!.getArgumentCompletions;
    assert.deepEqual(complete("d"), [{ value: "desc", label: "desc" }]);
    assert.deepEqual(complete("o"), [{ value: "output", label: "output" }]);
    assert.equal(complete("").length, 6);
    assert.equal(complete("zz"), null);
  });
});

describe("/codemie-capabilities", () => {
  for (const mode of MODES) {
    test(`shows the capability table in ${mode} mode`, async (t) => {
      const { pi } = startExtension(t, { env: COOKIE_ENV });
      const out = await run(t, pi, "codemie-capabilities", "", mode);
      assert.match(out.text!, /^# CodeMie deployment capabilities\n/);
      assert.ok(out.text!.includes(`| gpt-4.1 | chat | ${DASH} | ${DASH} | ${DASH} | ${DASH} | ${DASH} | ${DASH} |`));
      assert.ok(out.text!.includes(`| claude-opus-4-7 | claude | ${CHECK} |`));
      if (mode === "tui") assert.equal(out.type, "codemie-capabilities");
      if (mode === "ui") assert.equal(out.level, "info");
    });
  }

  test("the footnote names the metadata fields the capabilities come from", async (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const text = (await run(t, pi, "codemie-capabilities", "", "tui")).text!;
    assert.ok(text.endsWith("_Capabilities are read from each deployment's CodeMie model metadata (multimodal / supports_image_generation / features.tools)._"));
  });

  test("sorts chat models before Claude, each by id", async (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const rows = (await run(t, pi, "codemie-capabilities", "", "tui")).text!.split("\n").filter((line) => /^\| [a-z]/.test(line));
    const types = rows.map((row) => row.split(" | ")[1]);
    assert.equal(types.indexOf("claude"), types.lastIndexOf("chat") + 1);
    const chatIds = rows.filter((row) => row.split(" | ")[1] === "chat").map((row) => row.split(" | ")[0].slice(2));
    assert.deepEqual(chatIds, [...chatIds].sort((a, b) => a.localeCompare(b)));
  });

  test("filters by a capability", async (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const ctx = createCtx("tui", pi);
    ctx.modelRegistry = {
      getAvailable: () => [
        { provider: "codemie", id: "painter", capabilities: { image: true, vision: true } },
        { provider: "codemie", id: "plain" },
        { provider: "codemie-cli", id: "painter", capabilities: { image: true } },
      ],
    };
    const text = (await run(t, pi, "codemie-capabilities", "image", "tui", ctx)).text!;
    assert.match(text, /^# CodeMie deployment capabilities \(filter: image\)/);
    assert.ok(text.includes(`| painter | chat | ${DASH} | ${CHECK} | ${CHECK} | ${DASH} | ${DASH} | ${DASH} |`));
    assert.ok(!text.includes("| plain |"));
    assert.equal(text.split("\n").filter((line) => line.startsWith("| painter |")).length, 1);
  });
});

const BUDGET = `${DEFAULT_API}/v1/analytics/budget_usage`;
const CLI_SUMMARY = `${DEFAULT_API}/v1/analytics/cli-summary?time_period=last_24_hours`;
const SUMMARIES = `${DEFAULT_API}/v1/analytics/summaries?time_period=current_month`;
const SUMMARIES_BASE = `${DEFAULT_API}/v1/analytics/summaries`;
const budget = {
  data: {
    rows: [
      { project_name: "user@example.com", current_spending: 10, budget_limit: 100, total: 10 },
      { project_name: "user@example.com (cli)", current_spending: 2, budget_limit: 50, total: 4 },
    ],
  },
};
const insights = { data: { metrics: [{ id: "cli_cost", value: 1.5 }, { id: "total_tokens", value: 1000 }, { id: "unique_sessions", value: 2 }] } };
const summaries = (total: unknown) => ({ data: { metrics: [{ id: "total_money_spent", value: total }] } });
const fail = (status: number) => () => new Response("", { status, statusText: "Failed" });

describe("/codemie-usage", () => {
  for (const mode of MODES) {
    test(`shows usage with the orphaned row in ${mode} mode`, async (t) => {
      const { pi, errors } = startExtension(t, { env: COOKIE_ENV });
      const { calls } = routeFetch(t, [
        { url: BUDGET, respond: () => jsonResponse(budget) },
        { url: CLI_SUMMARY, respond: () => jsonResponse(insights) },
        { url: SUMMARIES, respond: () => jsonResponse(summaries("$17.50")) },
      ]);
      const out = await run(t, pi, "codemie-usage", "", mode);
      assert.ok(out.text!.includes("| user@example.com | $10.00 | $100.00 | 10.0% |"));
      assert.ok(out.text!.includes("| **Orphaned spend** | $5.50 |"));
      assert.ok(out.text!.includes("| CLI cost (last 24h) | $1.50 |"));
      assert.ok(out.text!.includes("https://codemie.lab.epam.com/analytics?tab=insights"));
      assert.equal(calls[0].headers.cookie, "_oauth2_proxy=env");
      assert.deepEqual(errors, []);
      if (mode === "tui") assert.equal(out.type, "codemie-usage");
      if (mode === "ui") assert.equal(out.level, "info");
    });
  }

  for (const mode of ["ui", "print"] as CtxMode[]) {
    test(`asks for a login when not authenticated in ${mode} mode`, async (t) => {
      const { pi } = startExtension(t);
      routeFetch(t, []);
      const out = await run(t, pi, "codemie-usage", "", mode);
      assert.equal(out.text, "Not authenticated with CodeMie yet — run /login codemie first.");
      if (mode === "ui") assert.equal(out.level, "warning");
    });
  }

  test("reports a failed budget request", async (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    routeFetch(t, [{ url: BUDGET, respond: fail(500) }]);
    const out = await run(t, pi, "codemie-usage", "", "ui");
    assert.equal(out.text, "Failed to fetch CodeMie budget usage (HTTP 500 Failed).");
    assert.equal(out.level, "warning");
  });

  test("shows the budget table when the insights request fails", async (t) => {
    const { pi, errors } = startExtension(t, { env: COOKIE_ENV });
    routeFetch(t, [
      { url: BUDGET, respond: () => jsonResponse(budget) },
      { url: CLI_SUMMARY, respond: fail(502) },
      { url: SUMMARIES, respond: () => jsonResponse(summaries(12)) },
    ]);
    const out = await run(t, pi, "codemie-usage", "", "print");
    assert.ok(out.text!.includes("_(could not fetch"));
    assert.ok(!out.text!.includes("**Orphaned spend**"));
    assert.match(errors[0], /^\[codemie-usage\] Could not fetch fast CLI insights \(HTTP 502 Failed\); showing budget table only\.$/);
  });

  test("notes a failed summaries request", async (t) => {
    const { pi, errors } = startExtension(t, { env: COOKIE_ENV });
    routeFetch(t, [
      { url: BUDGET, respond: () => jsonResponse(budget) },
      { url: CLI_SUMMARY, respond: () => jsonResponse(insights) },
      { url: SUMMARIES, respond: fail(422) },
      { url: SUMMARIES_BASE, respond: fail(503) },
    ]);
    const out = await run(t, pi, "codemie-usage", "", "tui");
    assert.ok(out.text!.includes("> Orphaned-spend check skipped: could not fetch /v1/analytics/summaries (HTTP 503 Failed)"));
    assert.match(errors[0], /orphaned-spend row omitted\.$/);
  });

  test("notes an unreadable total with the response shape", async (t) => {
    const { pi, errors } = startExtension(t, { env: COOKIE_ENV });
    routeFetch(t, [
      { url: BUDGET, respond: () => jsonResponse(budget) },
      { url: CLI_SUMMARY, respond: () => jsonResponse(insights) },
      { url: SUMMARIES, respond: () => jsonResponse({ data: { metrics: [] } }) },
    ]);
    const out = await run(t, pi, "codemie-usage", "", "tui");
    assert.ok(out.text!.includes('> Orphaned-spend check skipped: could not read `total_money_spent` from /v1/analytics/summaries (shape: {"data":{"metrics":[]}})'));
    assert.match(errors[0], /^\[codemie-usage\] could not read `total_money_spent`/);
  });
});
