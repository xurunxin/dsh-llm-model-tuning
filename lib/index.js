/**
 * Host half of `dsh-llm-model-tuning`.
 *
 * The Models page card is browser-side, but it cannot read a provider's API key
 * or talk to the provider's gateway by itself: the credential belongs to the
 * Host and the browser may only call this same-origin `/api` surface. This half
 * therefore registers one exact Connection Fetch route —
 * `POST /api/dsh-llm-model-tuning/models` — which
 *
 * 1. looks the named provider profile up in the live `llm-pi-ai` settings
 *    descriptor (so a route declared only in the composition base is found),
 * 2. resolves the profile's `apiKeyEnv` through `credentials`,
 * 3. fetches the gateway's model listing with the protocol's native endpoint
 *    and headers,
 * 4. optionally completes sparse entries from the public models.dev catalog
 *    (`lib/modelsdev.js`) — the gateway always wins, models.dev only fills gaps,
 *    and an unreachable catalog never fails the import — and
 * 5. answers with the storable entries.
 *
 * The API key is used to build one request header and is never returned, logged,
 * or put into an error message; the models.dev request carries no credential.
 * `discoverGatewayModels` is exported separately so offline tests and live checks
 * can exercise the fetch+mapping+completion step without a Connection service,
 * a settings descriptor, or a running Harness.
 *
 * A second exact route, `POST /api/dsh-llm-model-tuning/tailscale`, controls the
 * local Tailscale network the same page configures: it reads `tailscale status`
 * for the connection state and runs `tailscale up` (with the auth key stored in
 * `credentials`) / `down` / `logout` on request. See `lib/tailscale.js`.
 *
 * @module dsh-llm-model-tuning
 */
import { readFileSync } from "node:fs"
import { mapModelListing } from "./magpie.js"
import {
  MODELS_DEV_URL,
  buildModelsDevIndex,
  enrichModels,
  matchModelsDevModel,
} from "./modelsdev.js"
import {
  TailscaleError,
  clearTailscaleConfig,
  connectTailscale,
  disconnectTailscale,
  logoutTailscale,
  readTailscaleConfig,
  readTailscaleState,
  writeTailscaleConfig,
} from "./tailscale.js"
import { installTailscale, tailscaleInstallSupport, uninstallTailscale } from "./tailscale-install.js"
import {
  UpdateError,
  checkForUpdate,
  compareVersions,
  downloadReleaseAsset,
  releaseAssetName,
  releaseCacheDir,
} from "./updater.js"

/** Re-exported models.dev surface for tests and live catalog checks. */
export { MODELS_DEV_URL, buildModelsDevIndex, enrichModels, matchModelsDevModel }

/** Re-exported Tailscale surface for tests and live network checks. */
export {
  TAILSCALE_RECORD_KEY,
  connectTailscale,
  parseTailscaleStatus,
  readTailscaleConfig,
  readTailscaleState,
} from "./tailscale.js"

/** Re-exported updater surface for tests and live GitHub Release checks. */
export {
  UPDATE_LATEST_RELEASE_URL,
  UPDATE_PACKAGE_NAME,
  UPDATE_REPOSITORY,
  checkForUpdate,
  compareVersions,
  downloadReleaseAsset,
  isNewerVersion,
  normalizeLatestRelease,
  parseChecksums,
  parseVersion,
  releaseAssetName,
  releaseCacheDir,
  releaseVersionFromTag,
} from "./updater.js"

const OWN_MANIFEST = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

/** Version of this loaded Host module, read from the package that ships it. */
export const PLUGIN_VERSION = OWN_MANIFEST.version

/** Package name used for GitHub release assets and plugin-manager expectations. */
const PACKAGE_NAME = OWN_MANIFEST.name

/** Cordis plugin name. */
export const name = "llm-model-tuning"

/** Services this host half needs: the profile lookup, its credential, and the route registry. */
export const inject = ["settings", "credentials", "connection"]

/** Exact Connection Fetch route the card posts to. */
const MODELS_ROUTE_PATH = "/api/dsh-llm-model-tuning/models"

/** Exact Connection Fetch route for Tailscale network control. */
const TAILSCALE_ROUTE_PATH = "/api/dsh-llm-model-tuning/tailscale"

/** Exact Connection Fetch route for GitHub Releases update checks and installs. */
const UPDATE_ROUTE_PATH = "/api/dsh-llm-model-tuning/update"

/** Settings namespace owned by the `llm-pi-ai` adapter. */
const DEFAULT_SETTINGS_NS = "llm-pi-ai"

/** Anthropic model-listing API version. */
const ANTHROPIC_VERSION = "2023-06-01"

/** Anthropic's largest model-list page; discovery reads one page. */
const ANTHROPIC_MODEL_LIMIT = 1000

/** One listing fetch may take at most this long, body included. */
const LISTING_TIMEOUT_MS = 20_000

/** One models.dev catalog fetch may take at most this long, body included. */
const MODELS_DEV_TIMEOUT_MS = 10_000

/** How long a loaded models.dev catalog is reused before a fresh fetch. */
const MODELS_DEV_TTL_MS = 6 * 60 * 60 * 1000

/** Politeness header for the public catalog endpoint. */
const MODELS_DEV_USER_AGENT = `${PACKAGE_NAME}/${PLUGIN_VERSION} (+https://models.dev)`

/** Protocols whose model listing this plugin knows how to read. */
const LISTABLE_PROTOCOLS = new Set(["openai-completions", "openai-responses", "anthropic-messages"])

/**
 * A discovery failure carrying the HTTP status the route should answer with.
 * Messages in this class are safe to show to the user: they name the endpoint,
 * the reference, or the protocol, never the credential value.
 */
class DiscoveryError extends Error {
  /**
   * @param message - user-facing Chinese explanation.
   * @param status - HTTP status for the route (400 request/profile, 502 gateway).
   */
  constructor(message, status) {
    super(message)
    this.name = "DiscoveryError"
    this.status = status
  }
}

/* ----------------------------------------------------------------- helpers -- */

/**
 * Whether a value is a plain data object (not null, array, or class instance).
 * @param value - candidate value.
 * @returns true for an object-shaped JSON value.
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * A trimmed, non-empty string, or `undefined`.
 * @param value - candidate value.
 * @returns the trimmed string when usable.
 */
function nonEmptyString(value) {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * A finite positive number, or `undefined`.
 * @param value - candidate value.
 * @returns the number when usable.
 */
function positiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * A finite non-negative number, or `undefined`; a TTL of `0` means "never reuse".
 * @param value - candidate value.
 * @returns the number when usable.
 */
function nonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * JSON response with no-store caching; every route answer goes through this.
 * @param payload - JSON-serializable body.
 * @param status - HTTP status code.
 * @returns the Fetch response.
 */
function jsonResponse(payload, status) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  })
}

/**
 * Replace an exact secret occurrence in a diagnostic string. Used on the few
 * messages built from caught errors, which could otherwise echo a credential
 * embedded in a malformed header value.
 * @param text - diagnostic text.
 * @param secret - the credential value, when one was used.
 * @returns the text with the secret removed.
 */
function redactSecret(text, secret) {
  if (typeof secret !== "string" || secret.length === 0) return text
  return text.split(secret).join("[已隐藏凭据]")
}

/**
 * A short reason for a failed HTTP exchange that never quotes a request header.
 * @param error - the caught error.
 * @returns the reason clause.
 */
function describeNetworkError(error) {
  if (error instanceof TypeError) return "请求头或网络参数无效"
  if (error instanceof Error && error.message.length > 0) return error.message
  return String(error)
}

/**
 * Start the listing deadline.
 *
 * `AbortSignal.timeout` is the primary mechanism (it covers both the request
 * and reading the response body); a manual AbortController keeps the same
 * guarantee on runtimes without it.
 * @param timeoutMs - deadline in milliseconds.
 * @returns the signal, a timed-out predicate, and a cleanup function.
 */
function startListingTimeout(timeoutMs) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    const signal = AbortSignal.timeout(timeoutMs)
    return { signal, timedOut: () => signal.aborted, clear: () => {} }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  // Do not keep a CLI/live-check process alive for the full deadline.
  if (typeof timer === "object" && timer !== null && typeof timer.unref === "function") timer.unref()
  return { signal: controller.signal, timedOut: () => controller.signal.aborted, clear: () => clearTimeout(timer) }
}

/**
 * Combine an internal deadline signal with an optional caller signal.
 * @param signals - candidate signals; falsey entries are skipped.
 * @returns one signal, or `undefined` when no signal was supplied.
 */
function combineSignals(signals) {
  const usable = signals.filter((signal) => signal !== undefined && signal !== null)
  if (usable.length === 0) return undefined
  if (usable.length === 1) return usable[0]
  if (typeof AbortSignal.any === "function") return AbortSignal.any(usable)
  // Node 20.0 predates AbortSignal.any; forwarding the first abort is enough.
  const controller = new AbortController()
  for (const signal of usable) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true })
  }
  return controller.signal
}

/**
 * Join the profile's base URL with its protocol's listing path.
 *
 * The base URL is treated as a prefix (not a URL to resolve against), and one
 * trailing slash is dropped so `https://gateway/v1/` lists at
 * `https://gateway/v1/models`. Anthropic Messages lists at `{root}/v1/models`,
 * where the root is the base without a trailing `/v1` segment — gateway
 * documentation publishes both spellings of the same root.
 * @param baseURL - configured route endpoint (already validated and trimmed).
 * @param api - route protocol.
 * @returns the absolute listing URL.
 */
function listingUrl(baseURL, api) {
  const base = baseURL.replace(/\/+$/, "")
  if (api !== "anthropic-messages") return `${base}/models`
  const root = base.endsWith("/v1") ? base.slice(0, -3) : base
  return `${root}/v1/models?limit=${String(ANTHROPIC_MODEL_LIMIT)}`
}

/* -------------------------------------------------------------- models.dev -- */

/**
 * Validated models.dev catalog and its built index, keyed by the identity of the
 * fetch implementation. Tests swap the global fetch per case, so a fresh stub
 * must never read a catalog another stub loaded; two calls with the same stub
 * reuse one load until its TTL expires or `resetModelsDevCache` is called.
 * @type {WeakMap<Function, { url: string, loadedAt: number, catalog: object, index: object }>}
 */
let modelsDevCache = new WeakMap()

/**
 * In-flight catalog loads, keyed like the cache, so concurrent imports with the
 * same fetch implementation share one request instead of stampeding models.dev.
 * @type {Map<Function, { url: string, promise: Promise<{ catalog: object, index: object }> }>}
 */
const modelsDevInflight = new Map()

/**
 * Resolve the models.dev settings for one call.
 *
 * Accepts both the nested form used by discovery options
 * (`{ modelsDev: { ... } }`) and the flat settings bag used by tests and live
 * checks (`{ catalog?, fetchImpl?, url?, timeoutMs?, ttlMs? }`). The fetch
 * implementation defaults to the caller's `fetchImpl`, then the global fetch.
 * @param options - discovery options or a flat models.dev settings bag.
 * @returns the resolved `{ catalog, fetchImpl, url, timeoutMs, ttlMs }`.
 */
function resolveModelsDevSettings(options = {}) {
  const nested = isRecord(options?.modelsDev) ? options.modelsDev : {}
  const pick = (key) => (nested[key] !== undefined ? nested[key] : options?.[key])
  const fetchImpl = typeof pick("fetchImpl") === "function" ? pick("fetchImpl") : globalThis.fetch
  return {
    catalog: pick("catalog"),
    fetchImpl,
    url: nonEmptyString(pick("url")) ?? MODELS_DEV_URL,
    timeoutMs: positiveNumber(pick("timeoutMs")) ?? MODELS_DEV_TIMEOUT_MS,
    ttlMs: nonNegativeNumber(pick("ttlMs")) ?? MODELS_DEV_TTL_MS,
  }
}

/**
 * Turn a catalog failure into one user-safe Chinese sentence.
 *
 * The raw error is never echoed: a stubbed or unexpected fetch failure could
 * carry arbitrary request details, and the sentence is shown to the browser.
 * @param error - the caught error.
 * @returns the safe sentence for the import answer.
 */
function describeModelsDevFailure(error) {
  const message = error instanceof Error ? error.message : ""
  if (message.includes("超时")) return "获取 models.dev 目录超时，已跳过自动补全"
  if (message.includes("格式无法识别")) return "models.dev 目录格式无法识别，已跳过自动补全"
  if (message.includes("不支持 fetch")) return "当前运行环境不支持 fetch，已跳过 models.dev 自动补全"
  return "models.dev 目录暂时无法获取，已跳过自动补全"
}

/**
 * Fetch and validate the models.dev catalog once, with its own deadline.
 *
 * The request is unauthenticated and carries a politeness user-agent; it has no
 * access to the gateway's credential. The thrown errors may carry a network
 * detail for diagnostics (never a credential — the request has none); the import
 * route sanitises them with `describeModelsDevFailure` before they reach the
 * browser. `buildModelsDevIndex` rejects a non-catalog body.
 * @param settings - resolved models.dev settings.
 * @returns `{ catalog, index }` — the validated catalog and its built index.
 * @throws {Error} when the catalog cannot be fetched or is not a catalog.
 */
async function fetchModelsDevCatalogOnce(settings) {
  if (typeof settings.fetchImpl !== "function") {
    throw new Error("当前运行环境不支持 fetch，无法获取 models.dev 目录")
  }
  const timeout = startListingTimeout(settings.timeoutMs)
  const timeoutError = () =>
    new Error(`获取 models.dev 目录超时（${String(Math.round(settings.timeoutMs / 1000))} 秒）`)

  try {
    let response
    try {
      response = await settings.fetchImpl(settings.url, {
        method: "GET",
        headers: { accept: "application/json", "user-agent": MODELS_DEV_USER_AGENT },
        signal: timeout.signal,
      })
    } catch (error) {
      if (timeout.timedOut()) throw timeoutError()
      throw new Error(`无法连接 models.dev：${describeNetworkError(error)}`)
    }

    if (!response.ok) {
      const body = response.body
      if (body !== null && body !== undefined && typeof body.cancel === "function") {
        void body.cancel().catch(() => {})
      }
      throw new Error(`models.dev 返回 HTTP ${String(response.status)}`)
    }

    let text
    try {
      text = await response.text()
    } catch (error) {
      if (timeout.timedOut()) throw timeoutError()
      throw new Error(`读取 models.dev 目录失败：${describeNetworkError(error)}`)
    }

    let catalog
    try {
      catalog = JSON.parse(text)
    } catch {
      throw new Error("models.dev 目录不是 JSON，无法解析")
    }
    return { catalog, index: buildModelsDevIndex(catalog) }
  } finally {
    timeout.clear()
  }
}

/**
 * Load the models.dev catalog, reusing the per-fetch-implementation cache.
 *
 * The cache key is the fetch implementation identity: a test that swaps
 * `globalThis.fetch` per case gets a fresh catalog, while repeated imports
 * through the same fetch reuse one load. Concurrent loads with the same fetch
 * and URL share one in-flight request. An injected `settings.catalog` bypasses
 * both the cache and the network (used by tests and the direct discovery API).
 * @param settings - resolved models.dev settings.
 * @returns `{ catalog, index }`.
 * @throws {Error} when no catalog is available.
 */
async function loadModelsDevCatalog(settings) {
  if (settings.catalog !== undefined) {
    return { catalog: settings.catalog, index: buildModelsDevIndex(settings.catalog) }
  }
  if (typeof settings.fetchImpl !== "function") {
    throw new Error("当前运行环境不支持 fetch，无法获取 models.dev 目录")
  }

  const key = settings.fetchImpl
  const cached = modelsDevCache.get(key)
  if (cached !== undefined && cached.url === settings.url && Date.now() - cached.loadedAt < settings.ttlMs) {
    return { catalog: cached.catalog, index: cached.index }
  }

  const pending = modelsDevInflight.get(key)
  if (pending !== undefined && pending.url === settings.url) return pending.promise

  const promise = fetchModelsDevCatalogOnce(settings)
    .then((loaded) => {
      modelsDevCache.set(key, {
        url: settings.url,
        loadedAt: Date.now(),
        catalog: loaded.catalog,
        index: loaded.index,
      })
      return loaded
    })
    .finally(() => {
      const current = modelsDevInflight.get(key)
      if (current !== undefined && current.promise === promise) modelsDevInflight.delete(key)
    })
  modelsDevInflight.set(key, { url: settings.url, promise })
  return promise
}

/**
 * Forget every cached models.dev catalog and stop sharing in-flight loads.
 *
 * The Host half exports this for tests that deliberately reuse one fetch
 * implementation across cases with different catalogs, and for live checks that
 * want a fresh copy of https://models.dev/api.json. A load that is already in
 * flight still completes and caches its result under the fresh map; only the
 * sharing/caching state is discarded, no request is aborted.
 */
export function resetModelsDevCache() {
  modelsDevCache = new WeakMap()
  modelsDevInflight.clear()
}

/**
 * Load the validated models.dev catalog for tests and live checks.
 *
 * Runs the same fetch, deadline, validation and cache path the import route
 * uses, so a live check proves the Host half's own behavior. `{ catalog }`
 * short-circuits the network and only validates the injected body.
 *
 * @param options - `{ catalog?, fetchImpl?, url?, timeoutMs?, ttlMs? }`, or the
 *   nested discovery form `{ modelsDev: { ... } }`; defaults are the module's
 *   constants.
 * @returns the validated catalog JSON object (`{ [providerId]: { models } }`).
 * @throws {Error} when the catalog cannot be fetched or is not a catalog.
 */
export async function fetchModelsDevCatalog(options = {}) {
  const loaded = await loadModelsDevCatalog(resolveModelsDevSettings(options))
  return loaded.catalog
}

/**
 * Whether at least one mapped model is sparse enough to need completion.
 *
 * A missing `contextWindow`, `maxTokens`, `input` or `reasoningEfforts`
 * triggers the whole-catalog lookup. The reasoning gap matters even when the
 * gateway enumerated nothing: the Magpie mapping may derive capacities and
 * modalities from the gateway's own spellings, so a model whose reasoning
 * levels the gateway does not enumerate would otherwise never be completed.
 * Once triggered, every gap on every model — including `name` — is filled.
 * @param models - the mapped model entries.
 * @returns true when the catalog should be loaded.
 */
function needsModelsDevCompletion(models) {
  return models.some(
    (entry) =>
      isRecord(entry) &&
      (entry.contextWindow === undefined ||
        entry.contextWindow === null ||
        entry.maxTokens === undefined ||
        entry.maxTokens === null ||
        !Array.isArray(entry.input) ||
        entry.input.length === 0 ||
        entry.reasoningEfforts === undefined ||
        entry.reasoningEfforts === null),
  )
}

/**
 * Complete a mapped listing from models.dev, never failing the import.
 *
 * The gateway mapping is authoritative: completion only fills absent fields.
 * Any catalog failure (network, timeout, malformed body) is contained into a
 * `modelsDev.available: false` report, so the import still succeeds with the
 * gateway entries and per-model warnings.
 * @param mapped - `{ models, warnings }` from `mapModelListing`.
 * @param options - discovery options carrying `enrich` and `modelsDev`.
 * @param gatewayFetchImpl - the fetch implementation the listing used, reused
 *   for the catalog unless `options.modelsDev.fetchImpl` overrides it.
 * @returns the mapped result, with `modelsDev` added when completion was attempted.
 */
async function completeFromModelsDev(mapped, options = {}, gatewayFetchImpl) {
  if (options?.enrich === false) return mapped
  if (!needsModelsDevCompletion(mapped.models)) return mapped

  const settings = resolveModelsDevSettings({ modelsDev: options?.modelsDev, fetchImpl: gatewayFetchImpl })
  try {
    const loaded = await loadModelsDevCatalog(settings)
    const completed = enrichModels(mapped.models, loaded.catalog, loaded.index)
    return { models: completed.models, warnings: mapped.warnings, modelsDev: completed.modelsDev }
  } catch (error) {
    return {
      models: mapped.models,
      warnings: mapped.warnings,
      modelsDev: { source: "models.dev", available: false, error: describeModelsDevFailure(error) },
    }
  }
}

/* --------------------------------------------------------------- discovery -- */

/**
 * Fetch one gateway's model listing and map it to storable entries.
 *
 * This is the fetch+mapping step of the import route, exported so it can be
 * called directly:
 *
 * ```js
 * await discoverGatewayModels({ baseURL, api, apiKey, headers, fetchImpl })
 * ```
 *
 * A route with no `apiKeyEnv`/`apiKey` is fetched unauthenticated. Headers from
 * the profile are forwarded (string values only); the protocol's auth header is
 * added last. The whole exchange — including reading the body — has a 20 s
 * deadline by default. Errors are `DiscoveryError`s whose `message` is safe to
 * show to the user and whose `status` says whether the profile (400) or the
 * gateway (502) is at fault.
 *
 * After mapping, a listing with at least one missing `contextWindow`,
 * `maxTokens`, `input` or `reasoningEfforts` is completed from models.dev,
 * unless `options.enrich === false`. Catalog trouble never throws: it is
 * reported as `modelsDev.available: false` and the mapped answer still
 * succeeds.
 *
 * @param profile - `{ baseURL?, api?, apiKey?, headers?, fetchImpl? }`; values
 *   are the resolved route profile, and `fetchImpl` lets tests stub the network.
 * @param options - `{ fetchImpl?, headers?, timeoutMs?, signal?, apiKey?,
 *   enrich?, modelsDev? }` overrides; `fetchImpl` may live here or on the
 *   profile, and `modelsDev` (`{ catalog?, fetchImpl?, url?, timeoutMs?,
 *   ttlMs? }`) overrides the completion fetch for tests.
 * @returns the mapped entries in listing order, plus per-model warnings, and a
 *   `modelsDev` completion report when completion was attempted.
 * @throws {DiscoveryError} when the profile is unusable or the gateway fails.
 */
export async function discoverGatewayModels(profile = {}, options = {}) {
  const baseURL = nonEmptyString(profile?.baseURL)
  const api = nonEmptyString(profile?.api) ?? "openai-completions"
  const apiKey = nonEmptyString(profile?.apiKey) ?? nonEmptyString(options?.apiKey)
  const timeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : LISTING_TIMEOUT_MS
  const fetchImpl = options?.fetchImpl ?? profile?.fetchImpl ?? globalThis.fetch
  const redact = (message) => redactSecret(message, apiKey)

  if (baseURL === undefined) throw new DiscoveryError("该供应商未配置 baseURL，无法拉取模型列表", 400)
  if (!LISTABLE_PROTOCOLS.has(api)) throw new DiscoveryError("该协议不支持自动拉取模型列表", 400)
  try {
    // Reject an unusable endpoint before blaming the network for it.
    new URL(baseURL)
  } catch {
    throw new DiscoveryError("该供应商的 baseURL 不是合法的 URL，无法拉取模型列表", 400)
  }
  if (typeof fetchImpl !== "function") {
    throw new DiscoveryError("当前运行环境不支持 fetch，无法拉取模型列表", 502)
  }

  const url = listingUrl(baseURL, api)
  // Contract order: start from the profile's own headers, then force the
  // listing's accept header, then add the protocol's auth header last.
  const headers = {}
  for (const source of [profile?.headers, options?.headers]) {
    if (!isRecord(source)) continue
    for (const [header, value] of Object.entries(source)) {
      if (typeof value === "string") headers[header.toLowerCase()] = value
    }
  }
  headers.accept = "application/json"
  if (api === "anthropic-messages") {
    headers["anthropic-version"] = ANTHROPIC_VERSION
    if (apiKey !== undefined) headers["x-api-key"] = apiKey
  } else if (apiKey !== undefined) {
    headers.authorization = `Bearer ${apiKey}`
  }

  const timeout = startListingTimeout(timeoutMs)
  const timeoutError = () =>
    new DiscoveryError(`拉取模型列表超时（${String(Math.round(timeoutMs / 1000))} 秒）：${url}`, 502)

  let response
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: combineSignals([timeout.signal, options?.signal]),
    })
  } catch (error) {
    timeout.clear()
    if (timeout.timedOut()) throw timeoutError()
    if (options?.signal?.aborted === true) throw new DiscoveryError("模型列表拉取已取消", 502)
    throw new DiscoveryError(redact(`无法连接网关 ${url}：${describeNetworkError(error)}`), 502)
  }

  try {
    if (!response.ok) {
      if (response.body !== null) void response.body.cancel().catch(() => {})
      const hint = response.status === 401 || response.status === 403 ? "，请检查 API key" : ""
      throw new DiscoveryError(`网关返回 HTTP ${String(response.status)}${hint}`, 502)
    }

    let text
    try {
      text = await response.text()
    } catch (error) {
      if (timeout.timedOut()) throw timeoutError()
      throw new DiscoveryError(redact(`读取网关响应失败：${describeNetworkError(error)}`), 502)
    }

    let body
    try {
      body = JSON.parse(text)
    } catch {
      throw new DiscoveryError("网关返回的内容不是 JSON，无法解析模型列表", 502)
    }

    let mapped
    try {
      mapped = mapModelListing(body)
    } catch (error) {
      throw new DiscoveryError(
        redact(`网关返回的模型列表无法解析：${error instanceof Error ? error.message : String(error)}`),
        502,
      )
    }
    return completeFromModelsDev(mapped, options, fetchImpl)
  } finally {
    timeout.clear()
  }
}

/* ------------------------------------------------------------------- route -- */

/**
 * Read the provider profile named by the request from the live settings
 * descriptor. The resolved section includes the composition base, so a route
 * declared only in `cordis.patch.yml` is found too.
 *
 * Two shapes hold a pi-ai route's profile. Before DSH 0.3.0 a route was always
 * an entry of the adapter row's `providers` dict; since 0.3.0 it may instead be
 * served by its own provider row (`@deepseek-ai/dsh-llm-pi-ai/provider`), whose
 * settings namespace *is* the profile form. The caller names the namespace it
 * reads, so both shapes resolve here.
 * @param ctx - the plugin context (services `settings`).
 * @param settingsNs - settings namespace to look in.
 * @param provider - route id to look up.
 * @returns the resolved provider profile, or a 400/502 response.
 */
async function resolveProviderProfile(ctx, settingsNs, provider) {
  let descriptors
  try {
    descriptors = await ctx.settings.describe({ redactSecrets: true })
  } catch {
    return { failure: jsonResponse({ ok: false, message: "读取供应商配置失败" }, 502) }
  }
  const descriptor = Array.isArray(descriptors)
    ? descriptors.find((row) => isRecord(row) && row.ns === settingsNs)
    : undefined
  if (descriptor === undefined) {
    return { failure: jsonResponse({ ok: false, message: `未找到设置命名空间「${settingsNs}」` }, 400) }
  }
  const value = isRecord(descriptor.value) ? descriptor.value : undefined
  const providers = isRecord(value?.providers) ? value.providers : undefined
  if (providers !== undefined) {
    const profile = providers[provider]
    if (!isRecord(profile)) {
      return { failure: jsonResponse({ ok: false, message: `未找到供应商「${provider}」的配置` }, 400) }
    }
    return { profile }
  }
  // A provider row: the namespace section is the route's own profile, and its
  // `provider` field names the route it declares.
  if (isRecord(value) && (value.provider === undefined || value.provider === provider)) {
    return { profile: value }
  }
  return { failure: jsonResponse({ ok: false, message: `未找到供应商「${provider}」的配置` }, 400) }
}

/**
 * Resolve the profile's credential reference, if it names one.
 * @param ctx - the plugin context (service `credentials`).
 * @param apiKeyEnv - the reference named by the profile, when present.
 * @returns `{ apiKey }` (possibly undefined for an unauthenticated route), or a 502 response.
 */
async function resolveApiKey(ctx, apiKeyEnv) {
  if (apiKeyEnv === undefined) return { apiKey: undefined }
  let hit
  try {
    hit = await ctx.credentials.resolve(apiKeyEnv)
  } catch {
    return { failure: jsonResponse({ ok: false, message: `读取凭据「${apiKeyEnv}」失败` }, 502) }
  }
  const value = isRecord(hit) ? hit.value : undefined
  if (typeof value !== "string" || value.trim().length === 0) {
    return {
      failure: jsonResponse(
        { ok: false, message: `未找到凭据「${apiKeyEnv}」，请先配置该供应商的 API key` },
        502,
      ),
    }
  }
  return { apiKey: value }
}

/**
 * Handle one `POST /api/dsh-llm-model-tuning/models` request.
 *
 * Request body: `{ provider: <route id>, settingsNs?: <namespace>,
 * enrich?: false }`; `enrich: false` opts out of the models.dev completion.
 * Success: `200 { ok: true, models, warnings }`, plus a `modelsDev` report when
 * completion was attempted.
 * Failure: `400` (bad request, unknown provider, unsupported protocol) or `502`
 * (gateway unreachable/refused, malformed listing, missing credential) with
 * `{ ok: false, message }` in Chinese.
 *
 * @param ctx - the plugin context.
 * @param request - the Fetch request built by the Connection bridge.
 * @returns the Fetch response; never throws.
 */
async function handleModelsRequest(ctx, request) {
  try {
    return await respondWithModels(ctx, request)
  } catch {
    // The failure paths above answer for themselves; anything reaching here is
    // an internal fault, and its raw error could carry request details.
    return jsonResponse({ ok: false, message: "拉取模型列表失败，请稍后重试" }, 502)
  }
}

/**
 * The route body, split out so the outer handler can contain unexpected throws.
 * @param ctx - the plugin context.
 * @param request - the Fetch request.
 * @returns the Fetch response.
 */
async function respondWithModels(ctx, request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonResponse({ ok: false, message: "请求体必须是 JSON" }, 400)
  }
  if (!isRecord(payload)) {
    return jsonResponse({ ok: false, message: "请求体必须是 JSON 对象" }, 400)
  }

  const provider = nonEmptyString(payload.provider)
  if (provider === undefined) {
    return jsonResponse({ ok: false, message: "请求缺少供应商标识（provider）" }, 400)
  }
  const settingsNs = nonEmptyString(payload.settingsNs) ?? DEFAULT_SETTINGS_NS

  const resolved = await resolveProviderProfile(ctx, settingsNs, provider)
  if (resolved.failure !== undefined) return resolved.failure
  const profile = resolved.profile

  const api = nonEmptyString(profile.api) ?? "openai-completions"
  if (!LISTABLE_PROTOCOLS.has(api)) {
    return jsonResponse({ ok: false, message: "该协议不支持自动拉取模型列表" }, 400)
  }

  const credential = await resolveApiKey(ctx, nonEmptyString(profile.apiKeyEnv))
  if (credential.failure !== undefined) return credential.failure

  let discovered
  try {
    discovered = await discoverGatewayModels(
      {
        baseURL: profile.baseURL,
        api,
        apiKey: credential.apiKey,
        headers: profile.headers,
      },
      payload.enrich === false ? { enrich: false } : {},
    )
  } catch (error) {
    const status = error instanceof DiscoveryError && error.status === 400 ? 400 : 502
    const message = error instanceof DiscoveryError ? error.message : "拉取模型列表失败，请稍后重试"
    ctx.logger?.warn?.(`llm-model-tuning: ${message}`)
    return jsonResponse({ ok: false, message }, status)
  }

  const answer = { ok: true, models: discovered.models, warnings: discovered.warnings }
  if (discovered.modelsDev !== undefined) answer.modelsDev = discovered.modelsDev
  return jsonResponse(answer, 200)
}

/* ------------------------------------------------------- auto-completion -- */

/** How long after a settings change the fallback completion pass runs. */
const AUTO_COMPLETE_DELAY_MS = 250

/**
 * Complete the capability fields of models that entered the `llm-pi-ai`
 * settings from another surface.
 *
 * DSH's built-in 获取可用模型 button (and the shipped Models page, and a hand
 * edit of the profile) copy only what the gateway disclosed — its discovery
 * keeps `contextWindow` / `maxTokens`, the shipped dialog adds nothing else —
 * and never consult models.dev. A model added there can therefore land without
 * `input` or `reasoningEfforts` (or with no capacities at all when the gateway
 * is sparse). This pass looks at every `models` list of the adapter row's
 * `providers` dict, completes the entries that are missing one of the fields
 * completion fills, and writes only those lists back. A value the settings
 * already declare always wins (`enrichModels` fills absent fields only), and a
 * list where nothing was filled is not written at all.
 *
 * @param ctx - the plugin context (services `settings`).
 * @returns how many provider `models` lists were rewritten.
 */
export async function completeMissingModelDetails(ctx) {
  let descriptors
  try {
    descriptors = await ctx.settings.describe()
  } catch {
    return 0
  }
  if (!Array.isArray(descriptors)) return 0
  const descriptor = descriptors.find((row) => isRecord(row) && row.ns === DEFAULT_SETTINGS_NS)
  if (descriptor === undefined) return 0
  // Read the user layer, not the resolved value: `value` carries every schema
  // default (e.g. `compat`) that the schema would inject, and writing it back
  // would materialize all of them into the user's file.
  const user = isRecord(descriptor.user) ? descriptor.user : undefined
  const providers = user === undefined ? undefined : user.providers
  if (!isRecord(providers)) return 0

  const pending = []
  for (const [providerId, profile] of Object.entries(providers)) {
    if (!isRecord(profile) || !Array.isArray(profile.models)) continue
    if (!profile.models.some((entry) => needsModelsDevCompletion([entry]))) continue
    pending.push([providerId, profile.models])
  }
  if (pending.length === 0) return 0

  let loaded
  try {
    loaded = await loadModelsDevCatalog(resolveModelsDevSettings({}))
  } catch {
    return 0
  }

  const ops = []
  for (const [providerId, models] of pending) {
    const completed = enrichModels(models, loaded.catalog, loaded.index)
    if (completed.modelsDev.enriched.length === 0) continue
    ops.push({ op: "set", path: ["providers", providerId, "models"], value: completed.models })
  }
  if (ops.length === 0) return 0

  try {
    await ctx.settings.mutate(DEFAULT_SETTINGS_NS, ops, descriptor.revision)
  } catch (error) {
    // A concurrent edit moved the revision; the next settings event retries.
    if (error !== null && typeof error === "object" && Reflect.get(error, "code") === "SETTINGS_CONFLICT") return 0
    throw error
  }
  return ops.length
}

/**
 * Run `fn` outside the HMR transaction that may be active on this async chain.
 *
 * A settings write goes through the config editor, which serializes through
 * `hmr.runExclusive`; a write attempted from inside that transaction's async
 * context is refused ("HMR transactions cannot be nested"). The settings change
 * event is emitted from inside such a transaction, and a timer armed there —
 * including the initial pass armed during this plugin's own HMR reload —
 * would inherit that context. HMR exposes the AsyncLocalStorage behind
 * `executing`; its `exit()` gives the callback a fresh context when present.
 * @param ctx - the plugin context.
 * @param fn - the callback to run.
 * @returns whatever `fn` returns.
 */
function outsideHmrTransaction(ctx, fn) {
  const hmr = typeof ctx.get === "function" ? ctx.get("hmr") : undefined
  const executing = hmr === undefined ? undefined : Reflect.get(hmr, "executing")
  if (executing !== undefined && typeof executing.exit === "function") return executing.exit(fn)
  return fn()
}

/**
 * Install the fallback completion: every `settings/document-updated` for the
 * pi-ai namespace schedules one debounced pass.
 * @param ctx - the plugin context.
 * @returns a disposer removing the listener and any pending timer.
 */
export function installModelAutocomplete(ctx) {
  let timer
  let running = false
  let again = false

  const run = async () => {
    if (running) {
      again = true
      return
    }
    running = true
    try {
      await completeMissingModelDetails(ctx)
    } catch (error) {
      ctx.logger?.warn?.(`llm-model-tuning: auto-completion failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      running = false
      if (again) {
        again = false
        schedule()
      }
    }
  }

  const schedule = () => {
    outsideHmrTransaction(ctx, () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        void run()
      }, AUTO_COMPLETE_DELAY_MS)
      if (typeof timer === "object" && timer !== null && typeof timer.unref === "function") timer.unref()
    })
  }

  const listener = (ns) => {
    if (String(ns) === DEFAULT_SETTINGS_NS) schedule()
  }
  const off = typeof ctx.on === "function" ? ctx.on("settings/document-updated", listener) : undefined
  // A profile that was saved before this plugin loaded still gets its models
  // completed once, without waiting for the next settings change.
  schedule()
  return () => {
    if (timer !== undefined) clearTimeout(timer)
    if (typeof off === "function") off()
  }
}

/* -------------------------------------------------------------- tailscale -- */

/**
 * The answer both `status` and every action give: the CLI's view plus the
 * stored-settings summary (never the auth key itself).
 * @param ctx - the plugin context (services `credentials`).
 * @returns the answer payload.
 */
async function tailscaleStatePayload(ctx) {
  const [state, config] = await Promise.all([readTailscaleState(), readTailscaleConfig(ctx.credentials)])
  return { ok: true, ...state, config, installer: tailscaleInstallSupport() }
}

/**
 * Handle one `POST /api/dsh-llm-model-tuning/tailscale` request.
 *
 * Body: `{ action }` where action is `status` (the default), `connect`,
 * `disconnect`, `logout`, `save`, `forget`, `install`, or `uninstall`.
 * `connect` and `save` also accept `{ authKey?, hostname?, acceptRoutes? }`; an
 * empty `authKey` keeps the stored one.
 * Success: `200 { ok: true, installed, backendState, …, config, installer }`.
 * Failure: `400` (bad request or missing auth key) or `502` (CLI failure) with
 * `{ ok: false, message }`.
 *
 * @param ctx - the plugin context.
 * @param request - the Fetch request built by the Connection bridge.
 * @returns the Fetch response; never throws.
 */
async function handleTailscaleRequest(ctx, request) {
  try {
    return await respondWithTailscale(ctx, request)
  } catch {
    return jsonResponse({ ok: false, message: "Tailscale 操作失败，请稍后重试" }, 502)
  }
}

/**
 * The route body, split out so the outer handler can contain unexpected throws.
 * @param ctx - the plugin context.
 * @param request - the Fetch request.
 * @returns the Fetch response.
 */
async function respondWithTailscale(ctx, request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonResponse({ ok: false, message: "请求体必须是 JSON" }, 400)
  }
  if (!isRecord(payload)) {
    return jsonResponse({ ok: false, message: "请求体必须是 JSON 对象" }, 400)
  }

  const action = nonEmptyString(payload.action) ?? "status"
  const patch = {
    authKey: typeof payload.authKey === "string" ? payload.authKey : undefined,
    hostname: typeof payload.hostname === "string" ? payload.hostname : undefined,
    acceptRoutes: typeof payload.acceptRoutes === "boolean" ? payload.acceptRoutes : undefined,
  }

  try {
    switch (action) {
      case "status":
        return jsonResponse(await tailscaleStatePayload(ctx), 200)
      case "save":
        await writeTailscaleConfig(ctx.credentials, patch)
        return jsonResponse(await tailscaleStatePayload(ctx), 200)
      case "forget":
        await clearTailscaleConfig(ctx.credentials)
        return jsonResponse(await tailscaleStatePayload(ctx), 200)
      case "connect":
        await connectTailscale(ctx.credentials, patch)
        return jsonResponse(await tailscaleStatePayload(ctx), 200)
      case "disconnect":
        await disconnectTailscale()
        return jsonResponse(await tailscaleStatePayload(ctx), 200)
      case "logout":
        await logoutTailscale()
        return jsonResponse(await tailscaleStatePayload(ctx), 200)
      case "install":
        await installTailscale()
        return jsonResponse(await tailscaleStatePayload(ctx), 200)
      case "uninstall":
        await uninstallTailscale()
        return jsonResponse(await tailscaleStatePayload(ctx), 200)
      default:
        return jsonResponse({ ok: false, message: `未知的 Tailscale 操作：${action}` }, 400)
    }
  } catch (error) {
    if (error instanceof TailscaleError) {
      return jsonResponse({ ok: false, message: error.message }, error.status)
    }
    const detail = error instanceof Error ? error.message : String(error)
    ctx.logger?.warn?.(`llm-model-tuning: tailscale ${action} failed: ${detail}`)
    return jsonResponse({ ok: false, message: "Tailscale 操作失败，请稍后重试" }, 502)
  }
}

/* ------------------------------------------------------------------ updates -- */

/** Successful release checks are reused for five minutes unless a manual refresh asks again. */
const UPDATE_CACHE_TTL_MS = 5 * 60 * 1000

/** Last successful GitHub Release check in this Host generation. */
let updateCheckCache

/** Drop the cached release check (tests and after an installation). */
export function resetUpdateCache() {
  updateCheckCache = undefined
}

/** Resolve DSH's optional plugin-manager service without making it a hard dependency. */
function pluginManagerOf(ctx) {
  if (typeof ctx.get === "function") return ctx.get("pluginManager")
  return ctx.pluginManager
}

/** Check GitHub for the newest stable community release, using the short in-memory cache. */
async function readUpdateCheck(refresh) {
  const now = Date.now()
  if (
    refresh !== true &&
    updateCheckCache !== undefined &&
    updateCheckCache.currentVersion === PLUGIN_VERSION &&
    now - updateCheckCache.at < UPDATE_CACHE_TTL_MS
  ) {
    return updateCheckCache.value
  }
  const value = await checkForUpdate({
    currentVersion: PLUGIN_VERSION,
    fetchImpl: globalThis.fetch,
  })
  updateCheckCache = { at: Date.now(), currentVersion: PLUGIN_VERSION, value }
  return value
}

/** Resolve HMR without making it a hard dependency; in-place updates need it. */
function hmrOf(ctx) {
  if (typeof ctx.get === "function") return ctx.get("hmr")
  return ctx.hmr
}

/** Check the plugin-manager capabilities and HMR needed for an in-process update. */
function updateInstallerOf(ctx) {
  const manager = pluginManagerOf(ctx)
  if (
    typeof manager?.installBundle !== "function" ||
    typeof manager?.removeBundle !== "function" ||
    typeof manager?.listBundles !== "function"
  ) {
    return { manager, canInstall: false, reason: "当前宿主未提供可用的插件管理器，无法自动安装更新。" }
  }
  if (hmrOf(ctx) === undefined) {
    return { manager, canInstall: false, reason: "当前 Profile 未启用 HMR，无法在运行中自动更新；请手动安装 GitHub Release 中的更新包。" }
  }
  return { manager, canInstall: true }
}

/** Whether a profile source is this version's verified tarball in our release cache. */
function isReleaseCacheSource(source, version) {
  if (typeof source !== "string") return false
  const normalized = source
    .replace(/\\/g, "/")
    .replace(/^file:(?:\/\/)?/i, "")
    .replace(/^\/+(?=[A-Za-z]:)/, "")
    .toLowerCase()
  return normalized.endsWith(`/cache/dsh-llm-model-tuning/releases/${releaseAssetName(version)}`.toLowerCase())
}

/** Read the installed dependency's source, version and selection for removal and rollback. */
async function installedBundleSnapshot(manager) {
  try {
    const bundles = await manager.listBundles({ names: [PACKAGE_NAME] })
    const entry = Array.isArray(bundles) ? bundles.find((bundle) => bundle?.name === PACKAGE_NAME) : undefined
    if (typeof entry?.source !== "string" || entry.source === "") return undefined
    return {
      source: entry.source,
      version: typeof entry.version === "string" && entry.version !== "" ? entry.version : PLUGIN_VERSION,
      enabled: entry.enabled !== false,
    }
  } catch {
    return undefined
  }
}

/** Short user-facing reason for a plugin-manager result that did not apply. */
function updateFailureDetail(result) {
  if (!isRecord(result)) return "插件管理器未返回结果"
  const error = result.error
  if (isRecord(error)) {
    if (typeof error.diagnostic === "string" && error.diagnostic.trim() !== "") {
      return error.diagnostic.trim().slice(0, 500)
    }
    if (typeof error.code === "string" && error.code !== "") return error.code
  }
  return typeof result.application === "string"
    ? `插件管理器应用状态为 ${result.application}`
    : "插件管理器未应用更新"
}

/**
 * Answer one update action.
 *
 * `check` asks GitHub for the latest stable release and adds the local
 * installer capability. `install` downloads and verifies the release tarball,
 * then asks DSH's plugin manager to remove the running old copy and install
 * the verified file from a clean state. Removing first matters on Windows and
 * pnpm: installing a same-name tarball over an existing development symlink
 * can otherwise leave the old symlink and lockfile entry in place. The previous
 * source is reinstalled if the new copy fails. A same-version `install` is
 * allowed only with `force: true`; downgrades are never installed.
 */
async function respondWithUpdate(ctx, payload) {
  const action = nonEmptyString(payload.action) ?? "check"
  if (action === "check") {
    const check = await readUpdateCheck(payload.refresh === true)
    const installer = updateInstallerOf(ctx)
    const canInstall = installer.canInstall
    const snapshot = canInstall ? await installedBundleSnapshot(installer.manager) : undefined
    const alreadyPublished = canInstall &&
      check.latest.version === check.currentVersion &&
      isReleaseCacheSource(snapshot?.source, check.latest.version)
    const answer = {
      ok: true,
      currentVersion: check.currentVersion,
      updateAvailable: check.updateAvailable,
      latest: check.latest,
      canInstall,
      canReinstall: canInstall && check.latest.version === check.currentVersion && !alreadyPublished,
    }
    if (!canInstall) answer.installUnavailableReason = installer.reason
    return jsonResponse(answer, 200)
  }
  if (action !== "install") {
    return jsonResponse({ ok: false, message: `未知的更新操作：${action}`, currentVersion: PLUGIN_VERSION }, 400)
  }

  const force = payload.force === true
  const check = await readUpdateCheck(true)
  const latest = check.latest
  const sameVersion = latest.version === PLUGIN_VERSION
  if (!check.updateAvailable && !(force && sameVersion)) {
    const ahead = compareVersions(latest.version, PLUGIN_VERSION) < 0
    return jsonResponse(
      {
        ok: false,
        code: ahead ? "not-newer" : "already-latest",
        message: ahead ? "当前版本高于最新 GitHub Release，不执行自动降级。" : "当前已是最新版本。",
        currentVersion: PLUGIN_VERSION,
        latest,
      },
      409,
    )
  }

  const installer = updateInstallerOf(ctx)
  if (!installer.canInstall) {
    return jsonResponse(
      {
        ok: false,
        code: "installer-unavailable",
        message: installer.reason,
        currentVersion: PLUGIN_VERSION,
        latest,
      },
      409,
    )
  }
  const manager = installer.manager

  let artifact
  try {
    artifact = await downloadReleaseAsset({
      latest,
      fetchImpl: globalThis.fetch,
      cacheDir: releaseCacheDir(),
    })
  } catch (error) {
    if (error instanceof UpdateError) {
      return jsonResponse(
        {
          ok: false,
          code: error.code,
          message: error.message,
          currentVersion: PLUGIN_VERSION,
          targetVersion: latest.version,
        },
        error.status,
      )
    }
    throw error
  }

  const previous = await installedBundleSnapshot(manager)
  if (previous === undefined) {
    return jsonResponse(
      {
        ok: false,
        code: "install-failed",
        message: "自动更新失败：无法读取当前安装来源，未改动已安装插件。",
        currentVersion: PLUGIN_VERSION,
        targetVersion: latest.version,
        artifact: { sha256: artifact.sha256, bytes: artifact.bytes },
      },
      502,
    )
  }

  let removal
  try {
    removal = await manager.removeBundle(PACKAGE_NAME)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    ctx.logger?.warn?.(`llm-model-tuning: update removal failed: ${detail}`)
    return jsonResponse(
      {
        ok: false,
        code: "remove-failed",
        message: `无法卸载当前版本以进行更新：${detail}`,
        currentVersion: PLUGIN_VERSION,
        targetVersion: latest.version,
        artifact: { sha256: artifact.sha256, bytes: artifact.bytes },
      },
      502,
    )
  }
  if (!isRecord(removal) || removal.application === "failed" || removal.application === "cancelled") {
    const detail = updateFailureDetail(removal)
    ctx.logger?.warn?.(`llm-model-tuning: update removal did not complete: ${detail}`)
    return jsonResponse(
      {
        ok: false,
        code: "remove-failed",
        message: `无法卸载当前版本以进行更新：${detail}`,
        currentVersion: PLUGIN_VERSION,
        targetVersion: latest.version,
        artifact: { sha256: artifact.sha256, bytes: artifact.bytes },
      },
      502,
    )
  }

  let result
  let installThrew
  try {
    result = await manager.installBundle(artifact.path, {
      expected: { name: PACKAGE_NAME, version: latest.version },
      enabled: true,
    })
  } catch (error) {
    installThrew = error
  }
  const applied = isRecord(result) && (result.application === "applied" || result.application === "restart-required")
  if (!applied) {
    const detail = installThrew !== undefined
      ? installThrew instanceof Error ? installThrew.message : String(installThrew)
      : updateFailureDetail(result)
    ctx.logger?.warn?.(`llm-model-tuning: update install did not apply: ${detail}`)

    let rollback
    let rollbackThrew
    try {
      rollback = await manager.installBundle(previous.source, {
        expected: { name: PACKAGE_NAME, version: previous.version },
        enabled: previous.enabled,
      })
    } catch (error) {
      rollbackThrew = error
    }
    const restored = isRecord(rollback) && (rollback.application === "applied" || rollback.application === "restart-required")
    const rollbackDetail = rollbackThrew !== undefined
      ? rollbackThrew instanceof Error ? rollbackThrew.message : String(rollbackThrew)
      : updateFailureDetail(rollback)
    ctx.logger?.warn?.(
      `llm-model-tuning: update rollback ${restored ? "restored the previous copy" : `failed: ${rollbackDetail}`}`,
    )
    const answer = {
      ok: false,
      code: "install-failed",
      message: restored
        ? `自动更新失败：${detail}。已恢复原安装。`
        : `自动更新失败：${detail}。恢复原安装也失败：${rollbackDetail}`,
      currentVersion: PLUGIN_VERSION,
      targetVersion: latest.version,
      restored,
      application: isRecord(result) && typeof result.application === "string" ? result.application : "failed",
    }
    if (isRecord(result)) {
      if (typeof result.stage === "string") answer.stage = result.stage
      if (isRecord(result.error) && typeof result.error.code === "string") answer.errorCode = result.error.code
      if (Array.isArray(result.pendingBuilds)) {
        answer.pendingBuilds = result.pendingBuilds.filter((entry) => typeof entry === "string")
      }
    }
    if (rollbackThrew !== undefined) answer.rollbackError = rollbackThrew instanceof Error ? rollbackThrew.message : String(rollbackThrew)
    return jsonResponse(answer, 502)
  }

  updateCheckCache = undefined
  const application = result.application
  const answer = {
    ok: true,
    application,
    fromVersion: PLUGIN_VERSION,
    toVersion: latest.version,
    version: typeof result.version === "string" ? result.version : latest.version,
    stage: typeof result.stage === "string" ? result.stage : "enable",
    changed: result.changed === true,
    message: application === "restart-required"
      ? `已安装 v${latest.version}，重启 DSH 后生效。`
      : `已更新到 v${latest.version}。`,
    artifact: { sha256: artifact.sha256, bytes: artifact.bytes },
  }
  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    answer.warnings = result.warnings.map((entry) => String(entry))
  }
  return jsonResponse(answer, 200)
}

/**
 * Handle one `POST /api/dsh-llm-model-tuning/update` request.
 * Body: `{ action?: "check" | "install", refresh?: boolean, force?: boolean }`.
 */
async function handleUpdateRequest(ctx, request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonResponse({ ok: false, message: "请求体必须是 JSON", currentVersion: PLUGIN_VERSION }, 400)
  }
  if (!isRecord(payload)) {
    return jsonResponse({ ok: false, message: "请求体必须是 JSON 对象", currentVersion: PLUGIN_VERSION }, 400)
  }
  try {
    return await respondWithUpdate(ctx, payload)
  } catch (error) {
    if (error instanceof UpdateError) {
      return jsonResponse(
        { ok: false, code: error.code, message: error.message, currentVersion: PLUGIN_VERSION },
        error.status,
      )
    }
    ctx.logger?.warn?.(
      `llm-model-tuning: update request failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    return jsonResponse(
      { ok: false, code: "UPDATE_FAILED", message: "更新操作失败，请稍后重试。", currentVersion: PLUGIN_VERSION },
      502,
    )
  }
}

/**
 * Mount the host half: register the three exact Connection Fetch routes the
 * settings page calls. The registrations live in `ctx.effect`, so they are
 * removed with this plugin's fiber — and the Connection service fails loudly on
 * a duplicate path instead of letting a second copy shadow the first.
 *
 * @param ctx - Host plugin context (injects `settings`, `credentials`, `connection`).
 */
export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: MODELS_ROUTE_PATH,
        methods: ["POST"],
        requestBody: "buffered",
        fetch: (request) => handleModelsRequest(ctx, request),
      }),
    `llm-model-tuning: ${MODELS_ROUTE_PATH} Fetch route`,
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: TAILSCALE_ROUTE_PATH,
        methods: ["POST"],
        requestBody: "buffered",
        fetch: (request) => handleTailscaleRequest(ctx, request),
      }),
    `llm-model-tuning: ${TAILSCALE_ROUTE_PATH} Fetch route`,
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: UPDATE_ROUTE_PATH,
        methods: ["POST"],
        requestBody: "buffered",
        fetch: (request) => handleUpdateRequest(ctx, request),
      }),
    `llm-model-tuning: ${UPDATE_ROUTE_PATH} Fetch route`,
  )
  ctx.effect(
    () => installModelAutocomplete(ctx),
    "llm-model-tuning: models.dev auto-completion",
  )
}
