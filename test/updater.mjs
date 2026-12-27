/**
 * Unit tests for the GitHub Releases updater: SemVer ordering, release/asset
 * validation, GitHub error mapping, checksum parsing, verified download, and
 * the cache that keeps the exact tarball handed to DSH's plugin manager.
 *
 * Run: node test/updater.mjs
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  UPDATE_CHECKSUMS_ASSET,
  UPDATE_LATEST_RELEASE_URL,
  UPDATE_REPOSITORY,
  UpdateError,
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
  sha256Hex,
} from "../lib/updater.js"

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

async function rejectsWithCode(fn, code, message) {
  let caught
  try {
    await fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof UpdateError, `${message}: expected UpdateError, got ${String(caught)}`)
  assert.equal(caught.code, code, `${message}: error code`)
  return caught
}

function releasePayload(version, overrides = {}) {
  const tag = `v${version}`
  const assetName = `dsh-llm-model-tuning-${version}.tgz`
  return {
    tag_name: tag,
    name: `v${version}`,
    draft: false,
    prerelease: false,
    published_at: "2026-12-27T00:00:00Z",
    body: "## Changes\n- Self update from GitHub Releases",
    html_url: `https://github.com/${UPDATE_REPOSITORY}/releases/tag/${tag}`,
    assets: [
      {
        name: assetName,
        size: 1234,
        browser_download_url: `https://github.com/${UPDATE_REPOSITORY}/releases/download/${tag}/${assetName}`,
      },
      {
        name: UPDATE_CHECKSUMS_ASSET,
        size: 100,
        browser_download_url: `https://github.com/${UPDATE_REPOSITORY}/releases/download/${tag}/${UPDATE_CHECKSUMS_ASSET}`,
      },
    ],
    ...overrides,
  }
}

await check("the updater exports the fixed public repository feed", () => {
  assert.equal(UPDATE_REPOSITORY, "xurunxin/dsh-llm-model-tuning")
  assert.equal(UPDATE_LATEST_RELEASE_URL, "https://api.github.com/repos/xurunxin/dsh-llm-model-tuning/releases/latest")
  assert.equal(releaseAssetName("1.10.0"), "dsh-llm-model-tuning-1.10.0.tgz")
})

await check("SemVer precedence orders major, minor, patch, and prereleases correctly", () => {
  assert.equal(compareVersions("1.10.0", "1.9.0"), 1)
  assert.equal(compareVersions("1.10.0", "1.10.0"), 0)
  assert.equal(compareVersions("1.10.0", "1.10.1"), -1)
  assert.equal(compareVersions("1.10.0-rc.1", "1.10.0"), -1)
  assert.equal(compareVersions("1.10.0", "1.10.0+build.5"), 0)
  assert.equal(compareVersions("1.10.0-rc.2", "1.10.0-rc.10"), -1)
  assert.equal(compareVersions("1.10.0-alpha", "1.10.0-alpha.1"), -1)
  assert.equal(isNewerVersion("1.10.0", "1.9.0"), true)
  assert.equal(isNewerVersion("1.9.0", "1.10.0"), false)
  assert.equal(parseVersion("1.10.0-rc.1").prerelease[0], "rc")
  assert.throws(() => parseVersion("1.10"), /无效的语义化版本号/)
  assert.throws(() => parseVersion("v1.10.0"), /无效的语义化版本号/)
})

await check("release tags accept an optional v prefix and reject non-versions", () => {
  assert.equal(releaseVersionFromTag("v1.10.0"), "1.10.0")
  assert.equal(releaseVersionFromTag("1.10.0"), "1.10.0")
  assert.equal(releaseVersionFromTag("v1.11.0-rc.1"), "1.11.0-rc.1")
  assert.throws(() => releaseVersionFromTag("latest"), /版本标签无法识别/)
  assert.throws(() => releaseVersionFromTag("v1.10"), /版本标签无法识别/)
  assert.throws(() => releaseAssetName("../../evil"), /无效的语义化版本号/)
})

await check("a valid latest release selects the expected tarball and marks a newer version", () => {
  const result = normalizeLatestRelease(releasePayload("1.11.0"), "1.10.0")
  assert.equal(result.source, "github")
  assert.equal(result.currentVersion, "1.10.0")
  assert.equal(result.updateAvailable, true)
  assert.equal(result.latest.version, "1.11.0")
  assert.equal(result.latest.tag, "v1.11.0")
  assert.equal(result.latest.url, "https://github.com/xurunxin/dsh-llm-model-tuning/releases/tag/v1.11.0")
  assert.equal(result.latest.asset.name, "dsh-llm-model-tuning-1.11.0.tgz")
  assert.equal(result.latest.asset.size, 1234)
  assert.equal(result.latest.checksumAsset.name, "SHA256SUMS.txt")
  assert.match(result.latest.notes, /GitHub Releases/)

  const equal = normalizeLatestRelease(releasePayload("1.10.0"), "1.10.0")
  assert.equal(equal.updateAvailable, false)
  const older = normalizeLatestRelease(releasePayload("1.9.0"), "1.10.0")
  assert.equal(older.updateAvailable, false)
})

await check("release parsing truncates notes and tolerates a missing optional checksum asset", () => {
  const payload = releasePayload("1.11.0", { body: "x".repeat(5000) })
  payload.assets = payload.assets.slice(0, 1)
  const result = normalizeLatestRelease(payload, "1.10.0")
  assert.equal(result.latest.notes.length, 4000)
  assert.equal(result.latest.checksumAsset, undefined)
  const noAssets = releasePayload("1.11.0", { assets: [] })
  assert.throws(() => normalizeLatestRelease(noAssets, "1.10.0"), (error) => error.code === "MISSING_RELEASE_ASSET")
})

await check("release parsing rejects drafts, prereleases, malformed tags, and untrusted asset URLs", () => {
  assert.throws(() => normalizeLatestRelease(releasePayload("1.11.0", { draft: true }), "1.10.0"), (error) => error.code === "INVALID_RELEASE")
  assert.throws(() => normalizeLatestRelease(releasePayload("1.11.0", { prerelease: true }), "1.10.0"), (error) => error.code === "INVALID_RELEASE")
  assert.throws(() => normalizeLatestRelease(releasePayload("1.11.0", { tag_name: "nightly" }), "1.10.0"), (error) => error.code === "INVALID_RELEASE")

  const foreign = releasePayload("1.11.0")
  foreign.assets[0].browser_download_url = `https://example.com/${UPDATE_REPOSITORY}/releases/download/v1.11.0/dsh-llm-model-tuning-1.11.0.tgz`
  assert.throws(() => normalizeLatestRelease(foreign, "1.10.0"), (error) => error.code === "INVALID_RELEASE")

  const wrongPath = releasePayload("1.11.0")
  wrongPath.assets[0].browser_download_url = `https://github.com/someone/else/releases/download/v1.11.0/dsh-llm-model-tuning-1.11.0.tgz`
  assert.throws(() => normalizeLatestRelease(wrongPath, "1.10.0"), (error) => error.code === "INVALID_RELEASE")

  const http = releasePayload("1.11.0")
  http.assets[0].browser_download_url = http.assets[0].browser_download_url.replace("https:", "http:")
  assert.throws(() => normalizeLatestRelease(http, "1.10.0"), (error) => error.code === "INVALID_RELEASE")
})

await check("checkForUpdate calls the GitHub latest-release API with the public headers", async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(releasePayload("1.11.0")), { status: 200 })
  }
  const result = await checkForUpdate({ currentVersion: "1.10.0", fetchImpl })
  assert.equal(result.updateAvailable, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, UPDATE_LATEST_RELEASE_URL)
  assert.equal(calls[0].init.method, "GET")
  assert.equal(calls[0].init.headers.accept, "application/vnd.github+json")
  assert.equal(calls[0].init.headers["x-github-api-version"], "2022-11-28")
  assert.equal(calls[0].init.headers["user-agent"], "dsh-llm-model-tuning-updater")
  assert.ok(calls[0].init.signal !== undefined)
})

await check("GitHub API failures map to stable safe UpdateError codes and statuses", async () => {
  const statusCase = async (status, code, message) => {
    const error = await rejectsWithCode(
      () => checkForUpdate({ currentVersion: "1.10.0", fetchImpl: async () => new Response("{}", { status }) }),
      code,
      `HTTP ${status}`,
    )
    assert.equal(error.status, 502)
    assert.match(error.message, message)
  }
  await statusCase(404, "NO_RELEASE", /尚未发布/)
  await statusCase(403, "RATE_LIMITED", /请求受限/)
  await statusCase(429, "RATE_LIMITED", /请求受限/)
  await statusCase(500, "GITHUB_HTTP_ERROR", /HTTP 500/)

  const timeout = await rejectsWithCode(
    () => checkForUpdate({
      currentVersion: "1.10.0",
      fetchImpl: async () => {
        const error = new Error("timed out")
        error.name = "TimeoutError"
        throw error
      },
    }),
    "TIMEOUT",
    "timeout",
  )
  assert.equal(timeout.status, 504)

  await rejectsWithCode(
    () => checkForUpdate({ currentVersion: "1.10.0", fetchImpl: async () => { throw new Error("offline") } }),
    "NETWORK",
    "network",
  )
  await rejectsWithCode(
    () => checkForUpdate({ currentVersion: "1.10.0", fetchImpl: async () => new Response("not json", { status: 200 }) }),
    "INVALID_RELEASE",
    "bad json",
  )
})

await check("checksum manifest parsing accepts sha256sum lines and rejects malformed input", () => {
  const digestA = "a".repeat(64)
  const digestB = "B".repeat(64)
  const parsed = parseChecksums(`${digestA}  dsh-llm-model-tuning-1.10.0.tgz\n${digestB} *SHA256SUMS.txt\n`)
  assert.equal(parsed.get("dsh-llm-model-tuning-1.10.0.tgz"), digestA)
  assert.equal(parsed.get("SHA256SUMS.txt"), "b".repeat(64))
  assert.equal(parsed.size, 2)
  assert.throws(() => parseChecksums("not a checksum"), (error) => error.code === "INVALID_CHECKSUM_FILE")
})

await check("cache location honours DSH_HOME and falls back to the user's .dsh", () => {
  const customHome = resolve("custom-dsh-home")
  const userHome = resolve("custom-user-home")
  assert.equal(
    releaseCacheDir({ DSH_HOME: customHome }, userHome),
    join(customHome, "cache", "dsh-llm-model-tuning", "releases"),
  )
  assert.equal(
    releaseCacheDir({}, userHome),
    join(userHome, ".dsh", "cache", "dsh-llm-model-tuning", "releases"),
  )
  assert.equal(sha256Hex(Buffer.from("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
})

await check("downloadReleaseAsset verifies SHA-256, caches the tarball, and reuses verified bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-update-unit-"))
  try {
    const version = "1.11.0"
    const payload = releasePayload(version)
    const latest = normalizeLatestRelease(payload, "1.10.0").latest
    const bytes = Buffer.from(`verified tarball ${version}`)
    const digest = createHash("sha256").update(bytes).digest("hex")
    payload.assets[0].digest = `sha256:${digest}`
    latest.asset.digest = `sha256:${digest}`
    const assetName = releaseAssetName(version)
    const checksum = `${digest}  ${assetName}\n`
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(url)
      if (url === latest.checksumAsset.url) return new Response(checksum, { status: 200 })
      if (url === latest.asset.url) return new Response(bytes, { status: 200 })
      throw new Error(`unexpected ${url}`)
    }

    const first = await downloadReleaseAsset({ latest, fetchImpl, cacheDir: root })
    assert.equal(first.sha256, digest)
    assert.equal(first.bytes, bytes.byteLength)
    assert.equal(first.cached, false)
    assert.equal(first.path, join(root, assetName))
    assert.deepEqual(await readFile(first.path), bytes)
    assert.deepEqual(calls, [latest.checksumAsset.url, latest.asset.url])

    const second = await downloadReleaseAsset({ latest, fetchImpl, cacheDir: root })
    assert.equal(second.cached, true)
    assert.equal(second.sha256, digest)
    assert.deepEqual(calls, [latest.checksumAsset.url, latest.asset.url, latest.checksumAsset.url])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check("downloadReleaseAsset refuses a checksum mismatch and leaves no tarball", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-update-unit-bad-"))
  try {
    const version = "1.11.0"
    const latest = normalizeLatestRelease(releasePayload(version), "1.10.0").latest
    const expected = "0".repeat(64)
    let assetFetches = 0
    const fetchImpl = async (url) => {
      if (url === latest.checksumAsset.url) {
        return new Response(`${expected}  ${latest.asset.name}\n`, { status: 200 })
      }
      assetFetches += 1
      return new Response(Buffer.from("tampered"), { status: 200 })
    }
    const error = await rejectsWithCode(
      () => downloadReleaseAsset({ latest, fetchImpl, cacheDir: root }),
      "CHECKSUM_MISMATCH",
      "tampered tarball",
    )
    assert.match(error.message, /SHA-256 校验失败/)
    assert.equal(assetFetches, 1)
    await assert.rejects(readFile(join(root, releaseAssetName(version))), (error) => error.code === "ENOENT")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check("downloadReleaseAsset requires the checksum manifest and rejects a conflicting GitHub digest", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-update-unit-digest-"))
  try {
    const version = "1.11.0"
    const payload = releasePayload(version)
    const latest = normalizeLatestRelease(payload, "1.10.0").latest
    const noChecksum = { ...latest }
    delete noChecksum.checksumAsset
    let called = 0
    await rejectsWithCode(
      () => downloadReleaseAsset({ latest: noChecksum, fetchImpl: async () => { called += 1; return new Response("") }, cacheDir: root }),
      "MISSING_CHECKSUM",
      "missing checksum asset",
    )
    assert.equal(called, 0, "no request is made without a checksum manifest")

    latest.asset.digest = `sha256:${"1".repeat(64)}`
    const expected = `${"2".repeat(64)}  ${latest.asset.name}\n`
    await rejectsWithCode(
      () => downloadReleaseAsset({
        latest,
        fetchImpl: async (url) => {
          assert.equal(url, latest.checksumAsset.url)
          return new Response(expected, { status: 200 })
        },
        cacheDir: root,
      }),
      "CHECKSUM_MISMATCH",
      "conflicting digest",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const failed = results.filter((entry) => !entry.ok)
for (const entry of results) {
  console.log(`${entry.ok ? "PASS" : "FAIL"}  ${entry.name}`)
  if (!entry.ok) console.log(`      ${entry.error}`)
}
console.log(`\n${String(results.length - failed.length)}/${String(results.length)} passed`)
if (failed.length > 0) process.exitCode = 1
