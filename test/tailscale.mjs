/**
 * Unit harness for the Tailscale Host module (`lib/tailscale.js`):
 * `status --json` parsing, the credentials-record settings, and the exact
 * `tailscale` argv the connect / disconnect / logout flows build.
 *
 * Every CLI call goes through an injected runner, so this suite never touches
 * the real Tailscale network (or even needs the CLI installed).
 *
 * Run: node test/tailscale.mjs
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  TAILSCALE_RECORD_KEY,
  TailscaleError,
  clearTailscaleConfig,
  connectTailscale,
  disconnectTailscale,
  logoutTailscale,
  parseTailscaleStatus,
  readTailscaleConfig,
  readTailscaleState,
  writeTailscaleConfig,
} from "../lib/tailscale.js"

const results = []
function check(name, fn) {
  results.push({ name, fn })
}

/** A tiny in-memory stand-in for the credentials service's record half. */
function makeCredentials() {
  const store = new Map()
  return {
    store,
    async readRecord(key) {
      return store.get(key)
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(store.get(key))
      if (next !== undefined) store.set(key, next)
      return store.get(key)
    },
    async deleteRecord(key) {
      store.delete(key)
    },
  }
}

/** One recorded command result. */
function ok(stdout = "") {
  return { ok: true, code: 0, stdout, stderr: "", missing: false }
}

/** The default answer to `status --json`. */
const STATUS_JSON = JSON.stringify({
  Version: "1.104.7",
  BackendState: "Running",
  AuthURL: "",
  TailscaleIPs: ["100.77.217.65", "fd7a:115c:a1e0::2b01:d998"],
  Self: { HostName: "DarkFlame", DNSName: "darkflame.tail86c561.ts.net." },
  CurrentTailnet: { Name: "xurunxin@gmail.com", MagicDNSSuffix: "tail86c561.ts.net", MagicDNSEnabled: true },
  Health: ["some health note"],
})

/**
 * Build a runner answering from a script; records every argv.
 * @param script - maps argv to a result, or undefined for the default ok answer.
 */
function makeRunner(script = () => undefined) {
  const calls = []
  const run = async (argv) => {
    calls.push(argv)
    const answer = script(argv)
    return answer ?? ok(argv[0] === "status" ? STATUS_JSON : "")
  }
  return { run, calls }
}

check("parseTailscaleStatus reads the fields the panel shows", () => {
  const view = parseTailscaleStatus(JSON.parse(STATUS_JSON))
  assert.equal(view.backendState, "Running")
  assert.equal(view.tailscaleIpv4, "100.77.217.65")
  assert.equal(view.tailscaleIpv6, "fd7a:115c:a1e0::2b01:d998")
  assert.equal(view.dnsName, "darkflame.tail86c561.ts.net", "the trailing dot is dropped")
  assert.equal(view.hostName, "DarkFlame")
  assert.equal(view.tailnetName, "xurunxin@gmail.com")
  assert.equal(view.magicDnsSuffix, "tail86c561.ts.net")
  assert.equal(view.version, "1.104.7")
  assert.deepEqual(view.health, ["some health note"])
})

check("parseTailscaleStatus survives an unexpected document", () => {
  const view = parseTailscaleStatus({ BackendState: "Stopped" })
  assert.equal(view.backendState, "Stopped")
  assert.equal(view.tailscaleIpv4, "")
  assert.equal(view.dnsName, "")
  assert.deepEqual(view.health, [])
})

check("readTailscaleState reports a missing CLI as installed: false", async () => {
  const state = await readTailscaleState(async () => ({ ok: false, code: null, stdout: "", stderr: "", missing: true }))
  assert.equal(state.installed, false)
})

check("readTailscaleState parses the JSON document", async () => {
  const { run } = makeRunner()
  const state = await readTailscaleState(run)
  assert.equal(state.installed, true)
  assert.equal(state.backendState, "Running")
  assert.equal(state.tailscaleIpv4, "100.77.217.65")
})

check("readTailscaleState keeps a CLI failure as commandError", async () => {
  const state = await readTailscaleState(async () => ({ ok: false, code: 1, stdout: "", stderr: "failed to connect to local tailscaled", missing: false }))
  assert.equal(state.installed, true)
  assert.match(state.commandError, /tailscaled/)
})

check("the settings record stores the key, hostname and acceptRoutes — never in settings", async () => {
  const credentials = makeCredentials()
  const empty = await readTailscaleConfig(credentials)
  assert.deepEqual(empty, { hasAuthKey: false, hostname: "", acceptRoutes: true })

  const after = await writeTailscaleConfig(credentials, { authKey: "tskey-auth-abc", hostname: "gateway-host", acceptRoutes: false })
  assert.equal(after.hasAuthKey, true)
  assert.equal(after.hostname, "gateway-host")
  assert.equal(after.acceptRoutes, false)
  assert.equal(JSON.stringify(after).includes("tskey-auth-abc"), false, "the summary never echoes the key")
  assert.equal(credentials.store.has(TAILSCALE_RECORD_KEY), true)

  const kept = await writeTailscaleConfig(credentials, { authKey: "", hostname: "other" })
  assert.equal(kept.hasAuthKey, true, "an empty authKey keeps the stored key")
  assert.equal(kept.hostname, "other")

  await clearTailscaleConfig(credentials)
  assert.equal(credentials.store.has(TAILSCALE_RECORD_KEY), false)
  assert.equal((await readTailscaleConfig(credentials)).hasAuthKey, false)
})

check("connect refuses a login-required machine that has no auth key", async () => {
  const credentials = makeCredentials()
  const { run } = makeRunner((argv) =>
    argv[0] === "status" ? ok(JSON.stringify({ BackendState: "NeedsLogin" })) : undefined,
  )
  await assert.rejects(() => connectTailscale(credentials, {}, run), (error) => {
    assert.ok(error instanceof TailscaleError)
    assert.equal(error.status, 400)
    assert.match(error.message, /Auth Key/)
    return true
  })
})

check("connect runs tailscale up with the key in a file and applies the options with set", async () => {
  const credentials = makeCredentials()
  await writeTailscaleConfig(credentials, { authKey: "tskey-auth-abc", hostname: "gateway-host", acceptRoutes: true })
  let keySeen
  let keyFilePath
  const { run, calls } = makeRunner((argv) => {
    if (argv[0] === "up") {
      keyFilePath = argv[1].slice("--auth-key=file:".length)
      keySeen = readFileSync(keyFilePath, "utf8")
      return ok("")
    }
    if (argv[0] === "status" && calls.length > 1) return ok(JSON.stringify({ BackendState: "Running", TailscaleIPs: ["100.1.1.1"] }))
    return undefined
  })

  const state = await connectTailscale(credentials, {}, run)
  assert.equal(state.backendState, "Running")

  assert.deepEqual(calls.map((argv) => argv[0]), ["status", "up", "set", "set", "status"])
  assert.match(calls[1][1], /^--auth-key=file:.+$/, "the key travels as a file argument, not its value")
  assert.equal(keySeen, "tskey-auth-abc", "the staged file holds the key")
  assert.equal(calls[2].join(" "), "set --hostname=gateway-host")
  assert.equal(calls[3].join(" "), "set --accept-routes=true")
})

check("connect without a stored key runs a plain tailscale up", async () => {
  const credentials = makeCredentials()
  const { run, calls } = makeRunner((argv) =>
    argv[0] === "status" ? ok(JSON.stringify({ BackendState: "Stopped" })) : undefined,
  )
  await connectTailscale(credentials, {}, run)
  assert.deepEqual(calls[1], ["up"], "a keyless up reconnects an already logged-in node")
})

check("disconnect and logout call down / logout", async () => {
  const credentials = makeCredentials()
  void credentials
  const down = makeRunner()
  await disconnectTailscale(down.run)
  assert.deepEqual(down.calls[0], ["down"])

  const out = makeRunner()
  await logoutTailscale(out.run)
  assert.deepEqual(out.calls[0], ["logout"])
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
