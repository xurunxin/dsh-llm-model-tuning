/**
 * Harness for the fallback models.dev completion (`completeMissingModelDetails`
 * and `installModelAutocomplete` in `lib/index.js`).
 *
 * Models added through DSH's built-in 获取可用模型 button (or a hand edit) can
 * land in `llm-pi-ai` without `input` / `reasoningEfforts` / capacities. This
 * suite proves the Host fills only the absent fields from models.dev, writes
 * only the provider models lists that gained something, and reacts to
 * `settings/document-updated`.
 *
 * Run: node test/autocomplete.mjs
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  MODELS_DEV_URL,
  completeMissingModelDetails,
  installModelAutocomplete,
  resetModelsDevCache,
} from "../lib/index.js"

const fixture = JSON.parse(readFileSync(new URL("./fixtures/models-dev.json", import.meta.url), "utf8"))

const results = []
function check(name, fn) {
  results.push({ name, fn })
}

/** A stub settings service plus the ctx surface the completion reads. */
function makeCtx({ descriptors, conflict = false } = {}) {
  const calls = []
  const ctx = {
    settings: {
      async describe() {
        return descriptors
      },
      async mutate(ns, ops, revision) {
        calls.push({ ns, ops, revision })
        if (conflict) {
          const error = new Error("conflict")
          error.code = "SETTINGS_CONFLICT"
          throw error
        }
      },
    },
    logger: { warn() {} },
  }
  return { ctx, calls }
}

/** Run `fn` with globalThis.fetch answering the models.dev catalog. */
async function withCatalog(fn) {
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url) === MODELS_DEV_URL) {
      return new Response(JSON.stringify(fixture), { status: 200, headers: { "content-type": "application/json" } })
    }
    throw new Error(`unexpected fetch ${String(url)}`)
  }
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
    resetModelsDevCache()
  }
}

check("completes a sparse model entry and writes only the affected provider list", async () => {
  resetModelsDevCache()
  const { ctx, calls } = makeCtx({
    descriptors: [{
      ns: "llm-pi-ai",
      revision: 7,
      user: {
        providers: {
          gw: { apiKeyEnv: "K", api: "openai-completions", baseURL: "http://gw/v1", models: [{ id: "gpt-6.1-sol" }] },
          other: {
            apiKeyEnv: "K",
            models: [{
              id: "gpt-6.1-sol", contextWindow: 1000, maxTokens: 10, input: ["text"],
              reasoningEfforts: { low: "low" },
            }],
          },
        },
      },
    }],
  })
  const count = await withCatalog(() => completeMissingModelDetails(ctx))
  assert.equal(count, 1, "only the list that gained fields is written")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].ns, "llm-pi-ai")
  assert.equal(calls[0].revision, 7, "the write is fenced by the descriptor revision")
  const op = calls[0].ops[0]
  assert.deepEqual(op.path, ["providers", "gw", "models"])
  const filled = op.value[0]
  assert.equal(filled.id, "gpt-6.1-sol")
  assert.equal(filled.contextWindow, 1050000)
  assert.equal(filled.maxTokens, 128000)
  assert.deepEqual(filled.input, ["text", "image"])
  assert.deepEqual(filled.reasoningEfforts, { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" })
})

check("a disclosed value always wins over the catalog", async () => {
  resetModelsDevCache()
  const { ctx, calls } = makeCtx({
    descriptors: [{
      ns: "llm-pi-ai",
      revision: 1,
      user: { providers: { gw: { models: [{ id: "gpt-6.1-sol", contextWindow: 42, input: ["text"] }] } } },
    }],
  })
  await withCatalog(() => completeMissingModelDetails(ctx))
  const filled = calls[0].ops[0].value[0]
  assert.equal(filled.contextWindow, 42, "a gateway/user value is kept")
  assert.deepEqual(filled.input, ["text"], "a disclosed modality list is kept")
  assert.equal(filled.maxTokens, 128000, "only the absent fields are filled")
})

check("a complete models list is not written at all", async () => {
  resetModelsDevCache()
  const { ctx, calls } = makeCtx({
    descriptors: [{
      ns: "llm-pi-ai",
      revision: 3,
      user: {
        providers: {
          gw: {
            models: [{
              id: "gpt-6.1-sol", contextWindow: 1, maxTokens: 1, input: ["text"],
              reasoningEfforts: { low: "low" },
            }],
          },
        },
      },
    }],
  })
  const count = await withCatalog(() => completeMissingModelDetails(ctx))
  assert.equal(count, 0)
  assert.equal(calls.length, 0)
})

check("unmatched models are left alone", async () => {
  resetModelsDevCache()
  const { ctx, calls } = makeCtx({
    descriptors: [{
      ns: "llm-pi-ai",
      revision: 3,
      user: { providers: { gw: { models: [{ id: "totally-unknown-model-xyz" }] } } },
    }],
  })
  const count = await withCatalog(() => completeMissingModelDetails(ctx))
  assert.equal(count, 0)
  assert.equal(calls.length, 0)
})

check("a stale revision is swallowed for the next settings event to retry", async () => {
  resetModelsDevCache()
  const { ctx } = makeCtx({
    descriptors: [{ ns: "llm-pi-ai", revision: 1, user: { providers: { gw: { models: [{ id: "gpt-6.1-sol" }] } } } }],
    conflict: true,
  })
  const count = await withCatalog(() => completeMissingModelDetails(ctx))
  assert.equal(count, 0)
})

check("no llm-pi-ai descriptor means nothing to do", async () => {
  const { ctx, calls } = makeCtx({ descriptors: [{ ns: "other", revision: 1, user: {} }] })
  assert.equal(await completeMissingModelDetails(ctx), 0)
  assert.equal(calls.length, 0)
})

check("installModelAutocomplete reacts to settings/document-updated for the pi-ai namespace", async () => {
  resetModelsDevCache()
  let listener
  const { ctx, calls } = makeCtx({
    descriptors: [{ ns: "llm-pi-ai", revision: 5, user: { providers: { gw: { models: [{ id: "gpt-6.1-sol" }] } } } }],
  })
  ctx.on = (name, fn) => {
    assert.equal(name, "settings/document-updated")
    listener = fn
    return () => { listener = undefined }
  }
  const dispose = installModelAutocomplete(ctx)
  // The install schedules its initial pass; let it run against the stub catalog.
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify(fixture), { status: 200 })
  try {
    await new Promise((resolve) => setTimeout(resolve, 400))
    const before = calls.length
    assert.ok(before >= 1, "the initial pass completes the sparse list")
    listener("llm-pi-ai")
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.ok(calls.length > before, "the document-updated event schedules another pass")
    listener("some-other-namespace")
    await new Promise((resolve) => setTimeout(resolve, 400))
  } finally {
    dispose()
    globalThis.fetch = original
    resetModelsDevCache()
  }
})

check("writes the user layer, never the schema-default-laden resolved value", async () => {
  resetModelsDevCache()
  const { ctx, calls } = makeCtx({
    descriptors: [{
      ns: "llm-pi-ai",
      revision: 2,
      user: { providers: { gw: { models: [{ id: "gpt-6.1-sol" }] } } },
      value: { providers: { gw: { models: [{ id: "gpt-6.1-sol", compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } }] } } },
    }],
  })
  await withCatalog(() => completeMissingModelDetails(ctx))
  const filled = calls[0].ops[0].value[0]
  assert.equal(filled.contextWindow, 1050000, "the user-layer entry is completed")
  assert.equal("compat" in filled, false, "no resolved-value default is materialized into the user layer")
})

let failed = 0
for (const { name, fn } of results) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${name}`)
    console.log(`      ${error instanceof Error ? error.message : String(error)}`)
  }
}
console.log(`\n${String(results.length - failed)}/${String(results.length)} passed`)
if (failed > 0) process.exitCode = 1
