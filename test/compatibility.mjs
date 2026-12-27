/**
 * Runtime-compatibility guard for DSH updates.
 *
 * dsh-app-boot admits a bundle (and each of its rows) before importing it:
 *
 *   - when `package.json` declares `engines.dsh`, that range alone decides, with
 *     `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`;
 *   - otherwise every peer named `@deepseek-ai/dsh` or `@deepseek-ai/dsh-*`
 *     must match the SAME runtime version (an exact pin from the previous build
 *     therefore fails on the next one);
 *   - neither declaration imposes no constraint.
 *
 * An unmet requirement is reported as `incompatible-version`: the bundle is
 * skipped at startup and its plugin silently disappears after an update. This
 * suite keeps this bundle's declaration honest against every runtime version we
 * claim to support, using a dependency-free comparator for the range subset the
 * manifest uses. Prereleases are first-class here — DSH's nightly builds are
 * `0.2.x-rc.N`, and a plain semver check without `includePrerelease` would
 * wrongly reject them.
 *
 * Check a freshly pushed runtime without editing this file:
 *
 *   DSH_COMPAT_VERSIONS=0.4.0-rc.1 npm test
 *
 * Run: node test/compatibility.mjs
 */
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))

/** Runtime versions the declaration must admit: floor, installed, next nightly. */
const KNOWN_VERSIONS = [
  "0.1.7",
  "0.2.1-rc.5",
  "0.2.2-rc.1",
  "0.2.2-rc.5",
  "0.3.0-rc.1",
  "0.3.0-rc.4",
  "0.3.0-rc.5",
  "0.4.0-rc.1",
]
const extra = (process.env.DSH_COMPAT_VERSIONS ?? "").split(",").map((value) => value.trim()).filter(Boolean)
const runtimeVersions = [...new Set([...KNOWN_VERSIONS, ...extra])]

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
function parseVersion(value) {
  const match = VERSION.exec(String(value).trim())
  if (!match) throw new Error(`not a semantic version: ${JSON.stringify(value)}`)
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  }
}
function compareIdentifier(a, b) {
  const numericA = /^\d+$/.test(a)
  const numericB = /^\d+$/.test(b)
  if (numericA && numericB) return Math.sign(Number(a) - Number(b))
  if (numericA !== numericB) return numericA ? -1 : 1
  return a === b ? 0 : a < b ? -1 : 1
}
/** Prerelease-aware comparison: a version with prerelease tags sorts below its release. */
function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  for (let index = 0; index < 3; index += 1) {
    if (left.parts[index] !== right.parts[index]) return Math.sign(left.parts[index] - right.parts[index])
  }
  if (left.pre.length === 0 || right.pre.length === 0) {
    return left.pre.length === right.pre.length ? 0 : left.pre.length === 0 ? 1 : -1
  }
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    if (index >= left.pre.length) return -1
    if (index >= right.pre.length) return 1
    const order = compareIdentifier(left.pre[index], right.pre[index])
    if (order !== 0) return order
  }
  return 0
}

/** Parse (and validate) the comparator subset a declared `engines.dsh` may use. */
function comparatorsOf(range) {
  return range.split("||").map((clause) => {
    const parts = clause.trim().split(/\s+/).filter(Boolean)
    assert(parts.length > 0, `engines.dsh has an empty clause: ${JSON.stringify(range)}`)
    return parts.map((comparator) => {
      if (comparator === "*") return { operator: "*", target: null }
      const match = /^(>=|<=|>|<|=)?(.+)$/.exec(comparator)
      assert(match, `unsupported engines.dsh comparator ${JSON.stringify(comparator)} — extend test/compatibility.mjs`)
      const target = match[2]
      assert(!/[~^]/.test(target), `engines.dsh uses a shorthand range (${JSON.stringify(comparator)}) — spell it out or extend test/compatibility.mjs`)
      parseVersion(target)
      return { operator: match[1] ?? "=", target }
    })
  })
}

/** Evaluate that subset against one runtime version. */
function satisfies(version, range) {
  return comparatorsOf(range).some((set) => set.every(({ operator, target }) => {
    if (operator === "*") return true
    const order = compareVersions(version, target)
    switch (operator) {
      case ">=": return order >= 0
      case ">": return order > 0
      case "<=": return order <= 0
      case "<": return order < 0
      default: return order === 0
    }
  }))
}

check("the bundle declares an explicit DSH compatibility range", () => {
  assert(pkg.engines && typeof pkg.engines === "object", "package.json has no engines block")
  const range = pkg.engines.dsh
  assert(typeof range === "string" && range.trim().length > 0, "engines.dsh is missing — declare a forward-compatible range so future runtimes are admitted")
  assert(!range.includes("workspace:"), "engines.dsh must be a published range, not a workspace: value")
  comparatorsOf(range)
})

check("no DSH peer pins this bundle to one runtime build", () => {
  const peers = Object.entries(pkg.peerDependencies ?? {}).filter(([name]) => name === "@deepseek-ai/dsh" || name.startsWith("@deepseek-ai/dsh-"))
  for (const [name, range] of peers) {
    assert(!/^\d/.test(String(range).trim()), `${name} pins the exact DSH build ${JSON.stringify(range)}; the next pushed runtime would reject it if engines.dsh were absent`)
  }
})

check("the declared range admits every supported and upcoming runtime", () => {
  const range = pkg.engines.dsh
  for (const version of runtimeVersions) {
    assert(satisfies(version, range), `engines.dsh ${JSON.stringify(range)} rejects dsh ${version}`)
  }
})

check("the range is a forward-compatible floor, not a pinned build", () => {
  const range = pkg.engines.dsh
  assert(!/^\s*\d/.test(range), `engines.dsh ${JSON.stringify(range)} starts with an exact version — the next pushed update would skip this bundle`)
  assert(satisfies("9.9.9", range), `engines.dsh ${JSON.stringify(range)} has an upper bound — a future runtime would skip this bundle`)
})

check("the Node floor still covers the runtime shipped with the next DSH", () => {
  const node = pkg.engines?.node
  const match = typeof node === "string" ? /^>=\s*(\d+)/.exec(node) : null
  const floor = match ? Number(match[1]) : undefined
  assert(floor !== undefined, `engines.node ${JSON.stringify(node)} cannot be checked`)
  assert(floor <= 24, `engines.node ${JSON.stringify(node)} excludes the Node 24 runtime DSH 0.2.2 requires`)
})

check("the client half asks for no service removed by the current runtime", () => {
  const source = readFileSync(join(root, "lib", "client.js"), "utf8")
  const declared = /const\s+inject\s*=\s*\[([^\]]*)\]/.exec(source)
  assert(declared, "the client half declares no inject list")
  assert(!declared[1].includes("settingsScope"), "the removed settingsScope service is still injected")
  assert(declared[1].includes("configForms"), "the card no longer uses the configForms settings transport")
})

const failed = results.filter((entry) => !entry.ok)
for (const entry of results) {
  console.log(`${entry.ok ? "PASS" : "FAIL"}  ${entry.name}`)
  if (!entry.ok) console.log(`      ${entry.error}`)
}
console.log(`\nChecked runtime versions: ${runtimeVersions.join(", ")}`)
console.log(`${String(results.length - failed.length)}/${String(results.length)} passed`)
if (failed.length > 0) process.exitCode = 1
