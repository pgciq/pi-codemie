// The extension factory through a fake pi: auth modes, provider registration,
// background discovery, the image-model stream and the entry renderers.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { Image, Markdown } from "@earendil-works/pi-tui";
import { convertLlmModel, loadCache } from "../extensions/codemie.ts";
import { createFakePi, flush, jsonResponse, makeCredential, paths, routeFetch, startExtension } from "./helpers.ts";
import type { FakePi, Route } from "./helpers.ts";

const DEFAULT_API = "https://codemie.lab.epam.com/code-assistant-api";
const COOKIE_ENV = { CODEMIE_COOKIE: "_oauth2_proxy=env" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const codemie = (pi: FakePi) => pi.providers.get("codemie")!;
const cli = (pi: FakePi) => pi.providers.get("codemie-cli")!;
const ids = (config: Record<string, any>) => config.models.map((m: { id: string }) => m.id);

describe("auth modes", () => {
  test("CODEMIE_COOKIE sends a Cookie header", (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    assert.deepEqual(codemie(pi).headers, { Cookie: "_oauth2_proxy=env" });
    assert.equal(codemie(pi).oauth, undefined);
    assert.equal(codemie(pi).apiKey, undefined);
  });

  test("CODEMIE_COOKIE wins over a bearer token", (t) => {
    const { pi } = startExtension(t, { env: { ...COOKIE_ENV, CODEMIE_JWT_TOKEN: "jwt" } });
    assert.equal(codemie(pi).apiKey, undefined);
    assert.equal(codemie(pi).headers.Cookie, "_oauth2_proxy=env");
  });

  test("CODEMIE_JWT_TOKEN wins over CODEMIE_API_KEY", (t) => {
    const { pi } = startExtension(t, { env: { CODEMIE_JWT_TOKEN: "jwt", CODEMIE_API_KEY: "key" } });
    assert.equal(codemie(pi).apiKey, "jwt");
  });

  test("CODEMIE_API_KEY becomes the bearer key", (t) => {
    const { pi } = startExtension(t, { env: { CODEMIE_API_KEY: "key" } });
    assert.equal(codemie(pi).apiKey, "key");
    assert.equal(codemie(pi).headers, undefined);
    assert.equal(codemie(pi).oauth, undefined);
  });

  for (const base of ["https://env.test/", "https://env.test/code-assistant-api"]) {
    test(`CODEMIE_BASE_URL ${base} is normalised to the API base`, (t) => {
      const { pi } = startExtension(t, { env: { ...COOKIE_ENV, CODEMIE_BASE_URL: base } });
      assert.equal(codemie(pi).baseUrl, "https://env.test/code-assistant-api/v1");
      assert.equal(cli(pi).baseUrl, "https://env.test/code-assistant-api/v1");
    });
  }

  test("OAuth mode without a stored session keeps the default URL", (t) => {
    const { pi } = startExtension(t);
    assert.equal(codemie(pi).baseUrl, `${DEFAULT_API}/v1`);
    assert.deepEqual(codemie(pi).headers, { Cookie: "$CODEMIE_SESSION_COOKIE" });
    assert.equal(typeof codemie(pi).oauth.login, "function");
    assert.equal(existsSync(paths.cookie()), false);
    assert.equal(process.env.CODEMIE_SESSION_COOKIE, undefined);
  });

  test("OAuth mode with a stored session uses its API URL and writes the cookie file", (t) => {
    const stored = makeCredential({ cookies: { _oauth2_proxy: "stored" }, apiUrl: "https://api.stored.test/code-assistant-api", expires: 1 });
    const { pi } = startExtension(t, { stored });
    assert.equal(codemie(pi).baseUrl, "https://api.stored.test/code-assistant-api/v1");
    assert.equal(readFileSync(paths.cookie(), "utf8"), "_oauth2_proxy=stored");
    assert.equal(process.env.CODEMIE_SESSION_COOKIE, "_oauth2_proxy=stored");
  });

  test("a stored session without an API URL keeps the default URL", (t) => {
    const { pi } = startExtension(t, { stored: { refresh: "{}", access: "a", expires: 1, apiUrl: "" } });
    assert.equal(codemie(pi).baseUrl, `${DEFAULT_API}/v1`);
  });
});

describe("provider registration", () => {
  test("registers both providers with the seed models", (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    assert.deepEqual(pi.registrations.map((r) => r.id), ["codemie", "codemie-cli"]);
    for (const config of [codemie(pi), cli(pi)]) {
      assert.equal(config.api, "openai-completions");
      assert.equal(config.baseUrl, `${DEFAULT_API}/v1`);
      assert.equal(typeof config.streamSimple, "function");
      assert.ok(config.models.length > 10);
    }
    assert.equal(codemie(pi).name, "CodeMie");
    assert.equal(cli(pi).name, "CodeMie (CLI billing channel)");
  });

  test("routes Claude to Anthropic Messages at the API root", (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const claude = codemie(pi).models.find((m: { id: string }) => m.id === "claude-opus-4-7");
    assert.equal(claude.api, "anthropic-messages");
    assert.equal(claude.baseUrl, DEFAULT_API);
    const gpt = codemie(pi).models.find((m: { id: string }) => m.id === "gpt-4.1");
    assert.equal(gpt.compat.supportsReasoningEffort, true);
  });

  test("the CLI provider adds the channel headers", (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const headers = cli(pi).headers;
    assert.equal(headers.Cookie, "_oauth2_proxy=env");
    assert.equal(headers["X-CodeMie-Client"], "codemie-pi");
    assert.equal(headers["X-CodeMie-CLI"], "codemie-cli/1.0.0");
    assert.match(headers["X-CodeMie-Session-ID"], UUID);
    assert.match(headers["X-CodeMie-Request-ID"], UUID);
    assert.equal(headers["X-CodeMie-Project"], undefined);
    assert.equal(codemie(pi).headers["X-CodeMie-Client"], undefined);
  });

  test("the CLI provider gets its own model objects", (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const a = codemie(pi).models;
    const b = cli(pi).models;
    assert.deepEqual(b, a);
    a.forEach((model: Record<string, any>, i: number) => {
      assert.notEqual(b[i], model);
      assert.notEqual(b[i].cost, model.cost);
      if (model.compat) assert.notEqual(b[i].compat, model.compat);
      if (model.thinkingLevelMap) assert.notEqual(b[i].thinkingLevelMap, model.thinkingLevelMap);
    });
  });

  test("cached models are used for the same API URL", (t) => {
    const models = [convertLlmModel({ deployment_name: "cached-model" })];
    const { pi } = startExtension(t, { env: COOKIE_ENV, cache: { apiUrl: DEFAULT_API, models, cliProject: "user@example.com" } });
    assert.deepEqual(ids(codemie(pi)), ["cached-model"]);
    assert.equal(cli(pi).headers["X-CodeMie-Project"], "user@example.com");
  });

  test("a cache for another API URL is ignored", (t) => {
    const models = [convertLlmModel({ deployment_name: "cached-model" })];
    const { pi } = startExtension(t, { env: COOKIE_ENV, cache: { apiUrl: "https://other.test/code-assistant-api", models } });
    assert.ok(!ids(codemie(pi)).includes("cached-model"));
  });
});

const MODELS_URL = `${DEFAULT_API}/v1/llm_models?include_all=true`;
const USER_URL = `${DEFAULT_API}/v1/user`;
const catalog = [
  { deployment_name: "gpt-4.1", features: { tools: true } },
  { deployment_name: "gemini-3.1-flash-image", supports_image_generation: true, multimodal: true },
];

describe("background discovery", () => {
  test("re-registers with the live catalog and the project, and caches it", async (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const { calls } = routeFetch(t, [
      { url: MODELS_URL, respond: () => jsonResponse(catalog) },
      { url: USER_URL, respond: () => jsonResponse({ username: "user@example.com" }) },
    ]);
    t.mock.timers.tick(99);
    assert.equal(calls.length, 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(calls[0].headers.cookie, "_oauth2_proxy=env");
    assert.equal(pi.registrations.length, 4);
    assert.deepEqual(ids(codemie(pi)), ["gpt-4.1", "gemini-3.1-flash-image"]);
    assert.equal(cli(pi).headers["X-CodeMie-Project"], "user@example.com");
    const cached = loadCache(DEFAULT_API);
    assert.equal(cached?.cliProject, "user@example.com");
    assert.equal(cached?.models.length, 2);
  });

  test("uses the bearer key in key mode", async (t) => {
    startExtension(t, { env: { CODEMIE_API_KEY: "key" } });
    const { calls } = routeFetch(t, [
      { url: MODELS_URL, respond: () => jsonResponse(catalog) },
      { url: USER_URL, respond: () => jsonResponse({ email: "user@example.com" }) },
    ]);
    t.mock.timers.tick(100);
    await flush();
    assert.equal(calls[0].headers.authorization, "Bearer key");
  });

  test("uses the stored OAuth cookie", async (t) => {
    startExtension(t, { stored: makeCredential({ cookies: { _oauth2_proxy: "stored" }, apiUrl: DEFAULT_API, expires: 1 }) });
    const { calls } = routeFetch(t, [{ url: MODELS_URL, respond: () => jsonResponse([]) }]);
    t.mock.timers.tick(100);
    await flush();
    assert.equal(calls[0].headers.cookie, "_oauth2_proxy=stored");
  });

  test("a failed model fetch keeps the current list", async (t) => {
    const { pi, errors } = startExtension(t, { env: COOKIE_ENV });
    routeFetch(t, [{ url: MODELS_URL, respond: () => new Response("", { status: 500, statusText: "Server Error" }) }]);
    t.mock.timers.tick(100);
    await flush();
    assert.equal(pi.registrations.length, 2);
    assert.ok(errors.some((line) => /Live model fetch failed \(HTTP 500 Server Error\)\. Keeping seed list\./.test(line)));
    assert.equal(loadCache(DEFAULT_API), null);
  });

  test("an empty catalog keeps the current list", async (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    routeFetch(t, [{ url: MODELS_URL, respond: () => jsonResponse([]) }]);
    t.mock.timers.tick(100);
    await flush();
    assert.equal(pi.registrations.length, 2);
  });

  test("a failed project lookup registers without the project header", async (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    routeFetch(t, [
      { url: MODELS_URL, respond: () => jsonResponse(catalog) },
      { url: USER_URL, respond: () => new Response("", { status: 401 }) },
    ]);
    t.mock.timers.tick(100);
    await flush();
    assert.equal(pi.registrations.length, 4);
    assert.equal(cli(pi).headers["X-CodeMie-Project"], undefined);
    assert.equal(loadCache(DEFAULT_API)?.cliProject, undefined);
  });

  test("no credentials makes no request", async (t) => {
    const { pi } = startExtension(t);
    routeFetch(t, []);
    t.mock.timers.tick(100);
    await flush();
    assert.equal(pi.registrations.length, 2);
  });

  test("a failure while registering is reported", async (t) => {
    const pi = createFakePi();
    const register = pi.registerProvider;
    pi.registerProvider = (id, config) => {
      if (pi.registrations.length >= 2) throw new Error("registry closed");
      register(id, config);
    };
    const { errors } = startExtension(t, { env: COOKIE_ENV, pi });
    routeFetch(t, [
      { url: MODELS_URL, respond: () => jsonResponse(catalog) },
      { url: USER_URL, respond: () => jsonResponse({ username: "u" }) },
    ]);
    t.mock.timers.tick(100);
    await flush();
    assert.ok(errors.some((line) => line === "[codemie] Model discovery failed after startup: registry closed"));
  });
});

/** Start in cookie mode and run discovery, so the image model is registered and the project is known. */
async function startWithImageModel(t: TestContext, extraRoutes: Route[] = []) {
  const { pi, errors } = startExtension(t, { env: COOKIE_ENV });
  const { calls } = routeFetch(t, [
    { url: MODELS_URL, respond: () => jsonResponse(catalog) },
    { url: USER_URL, respond: () => jsonResponse({ username: "user@example.com" }) },
    ...extraRoutes,
  ]);
  t.mock.timers.tick(100);
  await flush();
  const model = (provider: string, id = "gemini-3.1-flash-image") => ({
    ...pi.providers.get(provider)!.models.find((m: { id: string }) => m.id === id),
    provider,
  });
  return { pi, calls, errors, model };
}

async function collect(stream: AsyncIterable<Record<string, any>>) {
  const events: Record<string, any>[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const CHAT_URL = `${DEFAULT_API}/v1/chat/completions`;
const PNG_DATA = Buffer.from("png-bytes").toString("base64");

describe("streamSimple for image models", () => {
  test("saves a data-URI image, reports its path and appends an entry", async (t) => {
    const { pi, calls, model } = await startWithImageModel(t, [
      {
        method: "POST",
        url: CHAT_URL,
        respond: () =>
          jsonResponse({
            choices: [{ message: { content: "Here it is", images: [{ image_url: { url: `data:image/png;base64,${PNG_DATA}` } }] }, finish_reason: "stop" }],
          }),
      },
    ]);
    const events = await collect(codemie(pi).streamSimple({ ...model("codemie"), samplingParams: { temperature: 0.2 } }, { messages: [{ role: "user", content: "draw" }] }, {}));

    assert.deepEqual(events.map((e) => e.type), ["start", "text_start", "text_delta", "text_end", "done"]);
    const request = calls.find((c) => c.url === CHAT_URL)!;
    assert.equal(request.headers.cookie, "_oauth2_proxy=env");
    assert.equal(request.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(String(request.body)), {
      model: "gemini-3.1-flash-image",
      messages: [{ role: "user", content: "draw" }],
      stream: false,
      temperature: 0.2,
    });

    const entry = pi.entries.find((e) => e.type === "codemie-generated-image")!;
    assert.equal(entry.data.mimeType, "image/png");
    assert.ok(entry.data.path.startsWith(paths.images()));
    assert.match(entry.data.path, /codemie-\d+-[0-9a-f]{8}\.png$/);
    assert.equal(readFileSync(entry.data.path, "utf8"), "png-bytes");

    const done = events.at(-1)!;
    assert.equal(done.reason, "stop");
    assert.match(done.message.content[0].text, /^Here it is\n\nGenerated image saved to: \[.+\]\(file:\/\/\/.+\.png\)$/);
  });

  test("downloads a remote image and keeps its type", async (t) => {
    const { pi } = await startWithImageModel(t, [
      { method: "POST", url: CHAT_URL, respond: () => jsonResponse({ choices: [{ message: { images: [{ url: "https://img.test/a" }, "not-an-object"] } }] }) },
      { url: "https://img.test/a", respond: () => new Response("webp-bytes", { headers: [["content-type", "image/webp; q=1"]] }) },
    ]);
    const events = await collect(codemie(pi).streamSimple(pi.providers.get("codemie")!.models.find((m: { id: string }) => m.capabilities.image), { messages: [] }, {}));
    assert.equal(events.at(-1)!.type, "done");
    const entry = pi.entries.find((e) => e.type === "codemie-generated-image")!;
    assert.equal(entry.data.mimeType, "image/webp");
    assert.match(entry.data.path, /\.webp$/);
    assert.match(events.at(-1)!.message.content[0].text, /^Generated image saved to: /);
  });

  test("a JPEG data URI is saved as .jpg", async (t) => {
    const { pi, model } = await startWithImageModel(t, [
      { method: "POST", url: CHAT_URL, respond: () => jsonResponse({ choices: [{ message: { images: [{ image_url: { url: `data:image/jpeg;base64,${PNG_DATA}` } }] } }] }) },
    ]);
    await collect(codemie(pi).streamSimple(model("codemie"), { messages: [] }, {}));
    assert.match(pi.entries.at(-1)!.data.path, /\.jpg$/);
  });

  test("the CLI provider sends the channel headers and the project", async (t) => {
    const { pi, calls, model } = await startWithImageModel(t, [
      { method: "POST", url: CHAT_URL, respond: () => jsonResponse({ choices: [{ message: { content: "text only" } }] }) },
    ]);
    const events = await collect(cli(pi).streamSimple(model("codemie-cli"), { messages: [] }, {}));
    assert.equal(events.at(-1)!.message.content[0].text, "text only");
    const headers = calls.find((c) => c.url === CHAT_URL)!.headers;
    assert.equal(headers.cookie, "_oauth2_proxy=env");
    assert.equal(headers["x-codemie-client"], "codemie-pi");
    assert.equal(headers["x-codemie-project"], "user@example.com");
  });

  test("converts the conversation to chat messages", async (t) => {
    const { pi, calls, model } = await startWithImageModel(t, [
      { method: "POST", url: CHAT_URL, respond: () => jsonResponse({ choices: [{ message: { content: "ok" } }] }) },
    ]);
    const messages = [
      { role: "system", content: "dropped while a system prompt is set" },
      { role: "user", content: [{ type: "text", text: "describe" }, { type: "image", data: PNG_DATA, mimeType: "image/png" }] },
      { role: "assistant", content: [{ type: "text", text: "a cat" }, { type: "thinking", thinking: "..." }] },
      { role: "user", images: ["data:image/png;base64,AAAA"] },
    ];
    await collect(codemie(pi).streamSimple(model("codemie"), { systemPrompt: "be brief", messages }, {}));
    await collect(codemie(pi).streamSimple(model("codemie"), { messages: [{ role: "system", content: [{ type: "text", text: "sys" }] }, { role: "assistant" }] }, {}));
    const [first, second] = calls.filter((c) => c.url === CHAT_URL).map((c) => JSON.parse(String(c.body)).messages);

    // fix_image_model_message_conversion owns how pi image parts and tool
    // results are converted; only the text parts are asserted here.
    assert.deepEqual(first[0], { role: "system", content: "be brief" });
    assert.deepEqual(first[1].content[0], { type: "text", text: "describe" });
    assert.deepEqual(first[2], { role: "assistant", content: "a cat" });
    assert.deepEqual(first[3].content[0], { type: "text", text: "" });
    assert.equal(first.length, 4);
    assert.deepEqual(second, [{ role: "system", content: "sys" }, { role: "assistant", content: "" }]);
  });

  test("an HTTP error ends in an error event", async (t) => {
    const { pi, model } = await startWithImageModel(t, [
      { method: "POST", url: CHAT_URL, respond: () => new Response("quota exceeded", { status: 500 }) },
    ]);
    const events = await collect(codemie(pi).streamSimple(model("codemie"), { messages: [] }, {}));
    const last = events.at(-1)!;
    assert.equal(last.type, "error");
    assert.equal(last.reason, "error");
    assert.equal(last.error.errorMessage, "CodeMie image API HTTP 500: quota exceeded");
  });

  test("an empty answer ends in an error event", async (t) => {
    const { pi, model } = await startWithImageModel(t, [
      { method: "POST", url: CHAT_URL, respond: () => jsonResponse({ choices: [] }) },
    ]);
    const events = await collect(codemie(pi).streamSimple(model("codemie"), { messages: [] }, {}));
    assert.equal(events.at(-1)!.error.errorMessage, "CodeMie returned neither an image nor text");
  });

  test("a failed image download ends in an error event", async (t) => {
    const { pi, model } = await startWithImageModel(t, [
      { method: "POST", url: CHAT_URL, respond: () => jsonResponse({ choices: [{ message: { images: [{ url: "https://img.test/gone" }] } }] }) },
      { url: "https://img.test/gone", respond: () => new Response("", { status: 404 }) },
    ]);
    const events = await collect(codemie(pi).streamSimple(model("codemie"), { messages: [] }, {}));
    assert.equal(events.at(-1)!.error.errorMessage, "Unable to download CodeMie image: HTTP 404");
  });

  test("an empty image ends in an error event", async (t) => {
    const { pi, model } = await startWithImageModel(t, [
      { method: "POST", url: CHAT_URL, respond: () => jsonResponse({ choices: [{ message: { images: [{ url: "data:image/png;base64," }] } }] }) },
    ]);
    const events = await collect(codemie(pi).streamSimple(model("codemie"), { messages: [] }, {}));
    assert.equal(events.at(-1)!.error.errorMessage, "CodeMie returned an empty image");
  });

  test("an aborted request ends with reason aborted", async (t) => {
    const { pi, model } = await startWithImageModel(t, [
      {
        method: "POST",
        url: CHAT_URL,
        respond: () => {
          throw new DOMException("aborted", "AbortError");
        },
      },
    ]);
    const controller = new AbortController();
    controller.abort();
    const events = await collect(codemie(pi).streamSimple(model("codemie"), { messages: [] }, { signal: controller.signal }));
    assert.equal(events.at(-1)!.reason, "aborted");
  });
});

describe("streamSimple for other models", () => {
  test("delegates to the OpenAI completions stream", async (t) => {
    const { pi, calls, model } = await startWithImageModel(t, [
      { method: "POST", url: CHAT_URL, respond: () => new Response("upstream down", { status: 500 }) },
    ]);
    const textModel = { ...model("codemie", "gpt-4.1"), api: "openai-completions", baseUrl: `${DEFAULT_API}/v1` };
    const events = await collect(codemie(pi).streamSimple(textModel, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { apiKey: "unused", maxRetries: 0 }));
    const request = calls.find((c) => c.url === CHAT_URL)!;
    assert.equal(JSON.parse(String(request.body)).model, "gpt-4.1");
    assert.equal(events.at(-1)!.type, "error");
    assert.equal(pi.entries.length, 0);
  });
});

describe("entry renderers", () => {
  test("prices, capabilities and usage render Markdown", (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    for (const type of ["codemie-prices", "codemie-capabilities", "codemie-usage"]) {
      assert.ok(pi.renderers.get(type)!({ data: { markdown: "# title" } }) instanceof Markdown, type);
    }
  });

  test("the image renderer shows the saved file", (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const path = join(paths.pi(), "image.png");
    writeFileSync(path, "png-bytes");
    const render = pi.renderers.get("codemie-generated-image")!;

    const themed = { fallbackColor: (s: string) => `[${s}]` };
    const image = render({ data: { path, mimeType: "image/png" } }, {}, themed);
    assert.ok(image instanceof Image);
    assert.equal(image.theme, themed);

    const wrapped = render({ data: { path } }, {}, { fg: (color: string, s: string) => `<${color}>${s}` });
    assert.equal(wrapped.mimeType, "image/png");
    assert.equal(wrapped.theme.fallbackColor("x"), "<toolOutput>x");
    assert.equal(render({ data: { path } }, {}, undefined).theme.fallbackColor("x"), "x");
  });

  test("the image renderer falls back to a link when the file is missing", (t) => {
    const { pi } = startExtension(t, { env: COOKIE_ENV });
    const render = pi.renderers.get("codemie-generated-image")!;
    assert.ok(render({ data: { path: join(paths.pi(), "missing.png") } }, {}, undefined) instanceof Markdown);
    assert.ok(render({}, {}, undefined) instanceof Markdown);
  });
});
