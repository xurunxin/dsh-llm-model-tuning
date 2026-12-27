/**
 * GitHub Releases updater for `dsh-llm-model-tuning`.
 *
 * The public repository is the update feed: one request to GitHub's
 * `releases/latest` endpoint names the newest stable release, selects the
 * release's npm-pack tarball and compares its tag with the installed manifest
 * version using SemVer precedence. Installing downloads the tarball and its
 * `SHA256SUMS.txt` asset, verifies the package hash, caches the verified file
 * under the DSH cache directory, and leaves the actual profile installation
 * to DSH's plugin manager. This module itself performs no profile writes.
 *
 * @module dsh-llm-model-tuning/updater
 */
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

/** GitHub repository that publishes this plugin's releases. */
export const UPDATE_REPOSITORY = "xurunxin/dsh-llm-model-tuning"

/** GitHub API endpoint for the newest published, non-prerelease release. */
export const UPDATE_LATEST_RELEASE_URL = `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`

/** Canonical release page; links in answers are built from this prefix. */
export const UPDATE_RELEASE_PAGE_PREFIX = `https://github.com/${UPDATE_REPOSITORY}/releases/tag/`

/** Name of the plugin package and prefix of its release tarball. */
export const UPDATE_PACKAGE_NAME = "dsh-llm-model-tuning"

/** Release asset carrying the checksums of the published tarball. */
export const UPDATE_CHECKSUMS_ASSET = "SHA256SUMS.txt"

/** One GitHub API request or asset download may take at most this long. */
export const UPDATE_TIMEOUT_MS = 15_000

/** Smallest reasonable ceiling for a release tarball (the packed plugin is a few hundred KiB). */
export const UPDATE_MAX_ASSET_BYTES = 32 * 1024 * 1024

/** Ceiling for the checksum manifest (a few hundred bytes). */
const UPDATE_MAX_CHECKSUM_BYTES = 256 * 1024

/** Maximum release-note text returned to the settings panel. */
const UPDATE_NOTES_LIMIT = 4000

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const CHECKSUM_LINE = /^([0-9a-fA-F]{64})\s+\*?(.+)$/
const SHA256_DIGEST = /^sha256:([0-9a-fA-F]{64})$/

/**
 * User-facing update failure carrying the HTTP status the Host route answers
 * with and a stable code the card can distinguish.
 */
export class UpdateError extends Error {
  /**
   * @param message - safe Chinese explanation.
   * @param status - HTTP status for the route (400/409 client, 502/504 upstream).
   * @param code - stable machine-readable failure code.
   */
  constructor(message, status = 502, code = "UPDATE_FAILED") {
    super(message)
    this.name = "UpdateError"
    this.status = status
    this.code = code
  }
}

/**
 * Parse an exact semantic version.
 * @param value - candidate version without a leading `v`.
 * @returns its numeric fields and prerelease identifiers.
 */
export function parseVersion(value) {
  if (typeof value !== "string") throw new UpdateError("版本号必须是字符串", 400, "INVALID_VERSION")
  const match = SEMVER.exec(value)
  if (match === null) throw new UpdateError(`无效的语义化版本号：${value}`, 400, "INVALID_VERSION")
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  }
}

/** Compare two SemVer identifiers according to SemVer 2.0.0 precedence. */
function compareIdentifier(left, right) {
  const leftNumeric = /^\d+$/.test(left)
  const rightNumeric = /^\d+$/.test(right)
  if (leftNumeric && rightNumeric) return Math.sign(Number(left) - Number(right))
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
  return left === right ? 0 : left < right ? -1 : 1
}

/**
 * Compare two semantic versions. Build metadata is ignored, as SemVer defines.
 * @param left - a semantic version string.
 * @param right - another semantic version string.
 * @returns -1, 0 or 1.
 */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return Math.sign(a[key] - b[key])
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    if (index >= a.prerelease.length) return -1
    if (index >= b.prerelease.length) return 1
    const order = compareIdentifier(a.prerelease[index], b.prerelease[index])
    if (order !== 0) return order
  }
  return 0
}

/** Whether `candidate` is strictly newer than `current`. */
export function isNewerVersion(candidate, current) {
  return compareVersions(candidate, current) > 0
}

/**
 * Normalize a release tag (`v1.2.3` or `1.2.3`) to its semantic version.
 * @param tag - the GitHub Release tag name.
 * @returns the version without its leading `v`.
 */
export function releaseVersionFromTag(tag) {
  if (typeof tag !== "string") throw new UpdateError("GitHub Release 缺少有效的 tag_name", 502, "INVALID_RELEASE")
  const text = tag.trim()
  const version = /^[vV]/.test(text) ? text.slice(1) : text
  try {
    parseVersion(version)
  } catch {
    throw new UpdateError(`GitHub Release 的版本标签无法识别：${JSON.stringify(tag)}`, 502, "INVALID_RELEASE")
  }
  return version
}

/** The release tarball name produced by `npm pack` for one version. */
export function releaseAssetName(version) {
  parseVersion(version)
  return `${UPDATE_PACKAGE_NAME}-${version}.tgz`
}

/** Validate and return one release asset's GitHub download URL. */
function releaseDownloadUrl(raw, name) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new UpdateError(`Release 资源「${name}」的下载地址无效`, 502, "INVALID_RELEASE")
  }
  const prefix = `/${UPDATE_REPOSITORY}/releases/download/`
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "github.com" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    !url.pathname.startsWith(prefix) ||
    !url.pathname.endsWith(`/${encodeURIComponent(name)}`)
  ) {
    throw new UpdateError(`Release 资源「${name}」不在预期的 GitHub 下载地址下`, 502, "INVALID_RELEASE")
  }
  return url.href
}

/** Convert one GitHub asset record into the small shape this updater exposes. */
function normalizeAsset(raw, name, optional = false) {
  if (raw === undefined) {
    if (optional) return undefined
    throw new UpdateError(`最新 Release 缺少更新包 ${name}`, 502, "MISSING_RELEASE_ASSET")
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UpdateError(`Release 资源「${name}」的格式无法识别`, 502, "INVALID_RELEASE")
  }
  if (raw.name !== name || typeof raw.browser_download_url !== "string") {
    throw new UpdateError(`Release 资源「${name}」的元数据不完整`, 502, "INVALID_RELEASE")
  }
  const asset = {
    name,
    url: releaseDownloadUrl(raw.browser_download_url, name),
  }
  if (typeof raw.size === "number" && Number.isSafeInteger(raw.size) && raw.size >= 0) asset.size = raw.size
  if (typeof raw.digest === "string" && SHA256_DIGEST.test(raw.digest)) asset.digest = raw.digest.toLowerCase()
  return asset
}

/**
 * Turn the GitHub `releases/latest` payload into the stable update-check
 * result. Only an explicit published release with the expected tarball and a
 * trusted github.com download URL passes.
 * @param payload - parsed GitHub API response.
 * @param currentVersion - the installed package version.
 * @returns `{ currentVersion, updateAvailable, latest }`.
 */
export function normalizeLatestRelease(payload, currentVersion) {
  parseVersion(currentVersion)
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new UpdateError("GitHub Release 响应格式无法识别", 502, "INVALID_RELEASE")
  }
  if (payload.draft === true) throw new UpdateError("GitHub 最新 Release 仍是草稿，无法更新", 502, "INVALID_RELEASE")
  if (payload.prerelease === true) {
    throw new UpdateError("GitHub 最新 Release 是预发布版本，当前更新通道只接受正式版本", 502, "INVALID_RELEASE")
  }
  if (typeof payload.tag_name !== "string" || payload.tag_name.trim() === "") {
    throw new UpdateError("GitHub Release 缺少 tag_name", 502, "INVALID_RELEASE")
  }
  const tag = payload.tag_name.trim()
  const version = releaseVersionFromTag(tag)
  const assets = Array.isArray(payload.assets) ? payload.assets : []
  const wanted = releaseAssetName(version)
  const asset = normalizeAsset(assets.find((entry) => entry?.name === wanted), wanted)
  const checksumAsset = normalizeAsset(assets.find((entry) => entry?.name === UPDATE_CHECKSUMS_ASSET), UPDATE_CHECKSUMS_ASSET, true)
  const notes = typeof payload.body === "string" ? payload.body.trim().slice(0, UPDATE_NOTES_LIMIT) : ""
  const latest = {
    version,
    tag,
    name: typeof payload.name === "string" && payload.name.trim() !== "" ? payload.name.trim() : tag,
    url: `${UPDATE_RELEASE_PAGE_PREFIX}${encodeURIComponent(tag)}`,
    publishedAt: typeof payload.published_at === "string" ? payload.published_at : "",
    notes,
    asset,
  }
  if (checksumAsset !== undefined) latest.checksumAsset = checksumAsset
  return {
    source: "github",
    currentVersion,
    updateAvailable: isNewerVersion(version, currentVersion),
    latest,
  }
}

/** Read a response body with an upper byte bound. */
async function boundedBody(response, maxBytes, label) {
  const declared = Number(response.headers?.get?.("content-length"))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new UpdateError(`${label}超过允许的最大大小`, 502, "RESPONSE_TOO_LARGE")
  }
  let buffer
  try {
    buffer = Buffer.from(await response.arrayBuffer())
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new UpdateError(`${label}超时，请稍后重试`, 504, "TIMEOUT")
    }
    throw new UpdateError(`读取${label}失败：${error instanceof Error ? error.message : String(error)}`, 502, "NETWORK")
  }
  if (buffer.byteLength > maxBytes) throw new UpdateError(`${label}超过允许的最大大小`, 502, "RESPONSE_TOO_LARGE")
  return buffer
}

/** GET one URL with a fixed timeout, mapping network and timeout errors to UpdateError. */
async function getResponse(url, { fetchImpl, timeoutMs, label }) {
  if (typeof fetchImpl !== "function") throw new UpdateError("当前环境没有可用的 fetch，无法检查更新", 502, "NO_FETCH")
  try {
    return await fetchImpl(url, {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "dsh-llm-model-tuning-updater",
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new UpdateError(`${label}超时，请稍后重试`, 504, "TIMEOUT")
    }
    throw new UpdateError(`${label}失败：${error instanceof Error ? error.message : String(error)}`, 502, "NETWORK")
  }
}

/**
 * Ask GitHub for the latest stable release and compare it with the installed version.
 * @param options.currentVersion - installed package version.
 * @param options.fetchImpl - fetch implementation (tests inject a stub).
 * @param options.timeoutMs - request deadline.
 * @returns normalized release-check result.
 */
export async function checkForUpdate({
  currentVersion,
  fetchImpl = globalThis.fetch,
  timeoutMs = UPDATE_TIMEOUT_MS,
} = {}) {
  parseVersion(currentVersion)
  const response = await getResponse(UPDATE_LATEST_RELEASE_URL, {
    fetchImpl,
    timeoutMs,
    label: "检查 GitHub 更新",
  })
  if (!response.ok) {
    if (response.status === 404) {
      throw new UpdateError("GitHub 仓库尚未发布可用的 Release", 502, "NO_RELEASE")
    }
    if (response.status === 403 || response.status === 429) {
      throw new UpdateError(`GitHub API 请求受限（HTTP ${String(response.status)}），请稍后重试`, 502, "RATE_LIMITED")
    }
    throw new UpdateError(`GitHub 返回 HTTP ${String(response.status)}`, 502, "GITHUB_HTTP_ERROR")
  }
  const buffer = await boundedBody(response, 1024 * 1024, "GitHub Release 响应")
  let payload
  try {
    payload = JSON.parse(buffer.toString("utf8"))
  } catch {
    throw new UpdateError("GitHub Release 返回了无法解析的响应", 502, "INVALID_RELEASE")
  }
  return normalizeLatestRelease(payload, currentVersion)
}

/**
 * Parse a `sha256sum`-format manifest.
 * @param text - manifest content.
 * @returns filename to lowercase hex digest.
 */
export function parseChecksums(text) {
  const checksums = new Map()
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === "") continue
    const match = CHECKSUM_LINE.exec(line)
    if (match === null) throw new UpdateError("Release 校验文件格式无法识别", 502, "INVALID_CHECKSUM_FILE")
    checksums.set(match[2].trim().replace(/^\*\//, ""), match[1].toLowerCase())
  }
  return checksums
}

/** SHA-256 hex digest of a buffer. */
export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex")
}

/**
 * The persistent cache directory for verified release tarballs. DSH_HOME is
 * honoured so desktop and CLI installations share their own cache.
 * @param env - environment to read (defaults to process.env).
 * @param home - fallback home directory.
 */
export function releaseCacheDir(env = process.env, home = homedir()) {
  const base = typeof env.DSH_HOME === "string" && env.DSH_HOME.trim() !== ""
    ? resolve(env.DSH_HOME)
    : join(home, ".dsh")
  return join(base, "cache", "dsh-llm-model-tuning", "releases")
}

/**
 * Download a release's checksum manifest and tarball, verify the tarball's
 * SHA-256 and cache the verified bytes. No installation happens here.
 * @param options.latest - normalized `latest` release object.
 * @param options.fetchImpl - fetch implementation.
 * @param options.cacheDir - directory for verified tarballs.
 * @param options.timeoutMs - per-request deadline.
 * @returns `{ path, sha256, bytes, cached }`.
 */
export async function downloadReleaseAsset({
  latest,
  fetchImpl = globalThis.fetch,
  cacheDir = releaseCacheDir(),
  timeoutMs = UPDATE_TIMEOUT_MS,
} = {}) {
  if (latest === null || typeof latest !== "object" || Array.isArray(latest)) {
    throw new UpdateError("更新包信息无效", 400, "INVALID_RELEASE")
  }
  const version = latest.version
  const name = releaseAssetName(version)
  const asset = latest.asset
  if (asset === null || typeof asset !== "object" || asset.name !== name) {
    throw new UpdateError(`更新包信息与版本 ${version} 不匹配`, 400, "INVALID_RELEASE")
  }
  const assetUrl = releaseDownloadUrl(asset.url, name)
  const checksum = latest.checksumAsset
  if (checksum === undefined || checksum === null || typeof checksum !== "object" || checksum.name !== UPDATE_CHECKSUMS_ASSET) {
    throw new UpdateError(`Release 缺少校验文件 ${UPDATE_CHECKSUMS_ASSET}，已拒绝安装`, 502, "MISSING_CHECKSUM")
  }
  const checksumUrl = releaseDownloadUrl(checksum.url, UPDATE_CHECKSUMS_ASSET)

  const checksumResponse = await getResponse(checksumUrl, { fetchImpl, timeoutMs, label: "下载 Release 校验文件" })
  if (!checksumResponse.ok) {
    throw new UpdateError(`下载 Release 校验文件失败：GitHub 返回 HTTP ${String(checksumResponse.status)}`, 502, "CHECKSUM_DOWNLOAD_FAILED")
  }
  const checksumBytes = await boundedBody(checksumResponse, UPDATE_MAX_CHECKSUM_BYTES, "Release 校验文件")
  const expected = parseChecksums(checksumBytes.toString("utf8")).get(name)
  if (expected === undefined) {
    throw new UpdateError(`Release 校验文件未列出 ${name}`, 502, "MISSING_CHECKSUM")
  }
  if (typeof asset.digest === "string" && SHA256_DIGEST.test(asset.digest)) {
    const digest = SHA256_DIGEST.exec(asset.digest)[1].toLowerCase()
    if (digest !== expected) throw new UpdateError("Release 的校验摘要彼此不一致，已拒绝安装", 502, "CHECKSUM_MISMATCH")
  }

  const target = join(resolve(cacheDir), name)
  try {
    const cached = await readFile(target)
    if (sha256Hex(cached) === expected) {
      return { path: target, sha256: expected, bytes: cached.byteLength, cached: true }
    }
  } catch {
    // Missing cache or an old corrupt copy: download and replace it below.
  }

  const response = await getResponse(assetUrl, { fetchImpl, timeoutMs, label: "下载 GitHub Release 更新包" })
  if (!response.ok) {
    throw new UpdateError(`下载更新包失败：GitHub 返回 HTTP ${String(response.status)}`, 502, "DOWNLOAD_FAILED")
  }
  const bytes = await boundedBody(response, UPDATE_MAX_ASSET_BYTES, "GitHub Release 更新包")
  const actual = sha256Hex(bytes)
  if (actual !== expected) throw new UpdateError("更新包 SHA-256 校验失败，已拒绝安装", 502, "CHECKSUM_MISMATCH")

  await mkdir(resolve(cacheDir), { recursive: true })
  const temporary = join(resolve(cacheDir), `.${name}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, bytes)
    await rm(target, { force: true })
    await rename(temporary, target)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw new UpdateError(`保存更新包失败：${error instanceof Error ? error.message : String(error)}`, 502, "CACHE_WRITE_FAILED")
  }
  return { path: target, sha256: expected, bytes: bytes.byteLength, cached: false }
}
