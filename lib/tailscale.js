/**
 * Tailscale network control for `dsh-llm-model-tuning`.
 *
 * A model gateway that lives inside a tailnet (a `100.x.y.z` address or a
 * `*.ts.net` MagicDNS name) is reachable only while this machine is on that
 * tailnet. The Host drives the local `tailscale` CLI: read state with
 * `status --json`, join with an auth key (`tailscale up`), and leave with
 * `down` or `logout`.
 *
 * The auth key and the join options live in one credentials-service record —
 * never in settings — and the key is handed to the CLI through a short-lived
 * file (`--auth-key=file:<path>`) rather than argv, so it does not appear in a
 * process listing. Every command's text output is treated as diagnostic text
 * that may reach the browser; the key is redacted before it does.
 *
 * @module dsh-llm-model-tuning/tailscale
 */
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Credential-record key holding the Tailscale auth key and join options. */
export const TAILSCALE_RECORD_KEY = "llm-model-tuning/tailscale"

/** Upper bound for one CLI call, in milliseconds. */
const COMMAND_TIMEOUT_MS = 30_000

/** Where the CLI normally lives on each platform; the bare name is the PATH fallback. */
const CLI_CANDIDATES = {
  win32: ["C:\\Program Files\\Tailscale\\tailscale.exe", "C:\\Program Files (x86)\\Tailscale\\tailscale.exe"],
  darwin: ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"],
  linux: ["/usr/bin/tailscale", "/usr/local/bin/tailscale"],
}

/** One Tailscale failure whose message is safe to show to the user. */
export class TailscaleError extends Error {
  /**
   * @param message - user-facing message.
   * @param status - HTTP status the route should answer with.
   */
  constructor(message, status = 502) {
    super(message)
    this.name = "TailscaleError"
    this.status = status
  }
}

/**
 * Whether a value is a plain data object (not null, array, or class instance).
 * @param value - candidate value.
 * @returns true for an object-shaped JSON value.
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Resolve the `tailscale` executable: a `DSH_TAILSCALE_BIN` override, the
 * platform's usual install path, then the bare name for PATH lookup.
 * @returns the executable to hand to `execFile`.
 */
export function tailscaleCli() {
  const override = process.env.DSH_TAILSCALE_BIN
  if (typeof override === "string" && override !== "" && existsSync(override)) return override
  for (const candidate of CLI_CANDIDATES[process.platform] ?? []) {
    if (existsSync(candidate)) return candidate
  }
  return "tailscale"
}

/**
 * Run one Tailscale CLI command.
 *
 * Never rejects: each outcome is a result object the caller turns into a
 * message. `missing` says the executable itself was not found, which the page
 * reports as "Tailscale is not installed".
 * @param args - arguments after the executable.
 * @returns `{ ok, code, stdout, stderr, missing }`.
 */
export function runTailscale(args) {
  const executable = tailscaleCli()
  return new Promise((resolve) => {
    execFile(
      executable,
      [...args],
      { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const text = String(stdout ?? "")
        const detail = String(stderr ?? "")
        if (error !== null) {
          const code = typeof error.code === "number" ? error.code : null
          resolve({ ok: false, code, stdout: text, stderr: detail, missing: error.code === "ENOENT" })
          return
        }
        resolve({ ok: true, code: 0, stdout: text, stderr: detail, missing: false })
      },
    )
  })
}

/**
 * The command runner the module-level helpers use. Tests replace it with a
 * stub so no real tailscale command runs; production leaves it at `runTailscale`.
 */
let activeRunner = runTailscale

/**
 * Replace the command runner for the module-level helpers (tests only).
 * @param run - a runner, or undefined to restore the real CLI runner.
 */
export function setTailscaleRunner(run) {
  activeRunner = typeof run === "function" ? run : runTailscale
}

/**
 * Shorten one failed command's text for a user-facing message.
 * @param result - one `runTailscale` outcome.
 * @returns one bounded line of diagnostic text.
 */
function describeFailure(result) {
  const text = (result.stderr.trim() || result.stdout.trim() || "").replace(/\s+/g, " ")
  if (text === "") return `exit ${String(result.code ?? "?")}`
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

/**
 * Replace an exact secret occurrence in a diagnostic string.
 * @param text - diagnostic text.
 * @param secret - the secret to remove.
 * @returns the text with the secret removed.
 */
function redact(text, secret) {
  if (typeof secret !== "string" || secret === "") return text
  return text.split(secret).join("[已隐藏凭据]")
}

/**
 * Turn one `tailscale status --json` document into the small view the settings
 * page renders. Fields the CLI omits stay empty strings: its JSON carries no
 * stability promise, so an unexpected shape must not throw.
 * @param document - the parsed JSON document.
 * @returns the status view.
 */
export function parseTailscaleStatus(document) {
  const json = isRecord(document) ? document : {}
  const self = isRecord(json.Self) ? json.Self : {}
  const tailnet = isRecord(json.CurrentTailnet) ? json.CurrentTailnet : {}
  const addresses = Array.isArray(json.TailscaleIPs)
    ? json.TailscaleIPs.filter((address) => typeof address === "string")
    : []
  const dnsName = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : ""
  return {
    backendState: typeof json.BackendState === "string" ? json.BackendState : "",
    tailscaleIpv4: addresses.find((address) => !address.includes(":")) ?? "",
    tailscaleIpv6: addresses.find((address) => address.includes(":")) ?? "",
    dnsName,
    hostName: typeof self.HostName === "string" ? self.HostName : "",
    tailnetName: typeof tailnet.Name === "string" ? tailnet.Name : "",
    magicDnsSuffix: typeof tailnet.MagicDNSSuffix === "string" ? tailnet.MagicDNSSuffix : "",
    authUrl: typeof json.AuthURL === "string" ? json.AuthURL : "",
    health: Array.isArray(json.Health) ? json.Health.filter((entry) => typeof entry === "string") : [],
    version: typeof json.Version === "string" ? json.Version : "",
  }
}

/** The status view of a machine whose CLI is not installed. */
const NOT_INSTALLED = Object.freeze({
  installed: false,
  backendState: "",
  tailscaleIpv4: "",
  tailscaleIpv6: "",
  dnsName: "",
  hostName: "",
  tailnetName: "",
  magicDnsSuffix: "",
  authUrl: "",
  health: [],
  version: "",
  commandError: "",
})

/**
 * Read the machine's Tailscale state through `tailscale status --json`.
 * @param run - command runner (tests substitute a stub).
 * @returns the status view; `installed: false` when the CLI is missing.
 */
export async function readTailscaleState(run = activeRunner) {
  let result
  try {
    result = await run(["status", "--json"])
  } catch (error) {
    return { ...NOT_INSTALLED, installed: true, commandError: String(error instanceof Error ? error.message : error) }
  }
  if (result.missing === true) return { ...NOT_INSTALLED }
  if (!result.ok) {
    return { ...NOT_INSTALLED, installed: true, commandError: describeFailure(result) }
  }
  let document
  try {
    document = JSON.parse(result.stdout)
  } catch {
    return { ...NOT_INSTALLED, installed: true, commandError: "tailscale status 返回的 JSON 无法解析" }
  }
  return { installed: true, ...parseTailscaleStatus(document) }
}

/**
 * Read the raw record payload, or an empty object when none is stored.
 * @param credentials - the credentials service.
 * @returns the record payload.
 */
async function readPayload(credentials) {
  const record = await credentials.readRecord(TAILSCALE_RECORD_KEY)
  if (isRecord(record) && record.kind === "grant" && isRecord(record.payload)) return record.payload
  return {}
}

/**
 * Read the stored Tailscale settings for display: never the key itself.
 * @param credentials - the credentials service.
 * @returns `{ hasAuthKey, hostname, acceptRoutes }`.
 */
export async function readTailscaleConfig(credentials) {
  const payload = await readPayload(credentials)
  return {
    hasAuthKey: typeof payload.authKey === "string" && payload.authKey.length > 0,
    hostname: typeof payload.hostname === "string" ? payload.hostname : "",
    acceptRoutes: payload.acceptRoutes !== false,
  }
}

/**
 * Merge one patch into the stored Tailscale settings.
 *
 * `authKey` is only replaced by a non-empty string (an empty form field means
 * "keep the stored key"); `hostname` and `acceptRoutes` are written as given.
 * @param credentials - the credentials service.
 * @param patch - `{ authKey?, hostname?, acceptRoutes? }`.
 * @returns the summary after the write.
 */
export async function writeTailscaleConfig(credentials, patch = {}) {
  await credentials.modifyRecord(TAILSCALE_RECORD_KEY, async (current) => {
    const payload = isRecord(current) && current.kind === "grant" && isRecord(current.payload)
      ? { ...current.payload }
      : {}
    if (typeof patch.authKey === "string" && patch.authKey !== "") payload.authKey = patch.authKey
    if (typeof patch.hostname === "string") payload.hostname = patch.hostname
    if (typeof patch.acceptRoutes === "boolean") payload.acceptRoutes = patch.acceptRoutes
    return { kind: "grant", payload }
  })
  return readTailscaleConfig(credentials)
}

/**
 * Forget the stored auth key and join options.
 * @param credentials - the credentials service.
 */
export async function clearTailscaleConfig(credentials) {
  await credentials.deleteRecord(TAILSCALE_RECORD_KEY)
}

/**
 * Run `callback` with the auth key staged in a short-lived file and its
 * `file:` argument, then remove the file.
 * @param authKey - the secret, or undefined for a keyless `tailscale up`.
 * @param callback - receives the `--auth-key=` argument, or undefined.
 * @returns the callback's result.
 */
async function withAuthKeyFile(authKey, callback) {
  if (typeof authKey !== "string" || authKey === "") return callback(undefined)
  const directory = await mkdtemp(join(tmpdir(), "dsh-tailscale-"))
  const file = join(directory, "authkey")
  try {
    await writeFile(file, authKey, { encoding: "utf8", mode: 0o600 })
    return await callback(`--auth-key=file:${file}`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/**
 * Join the tailnet: `tailscale up`, with the stored auth key when there is one.
 *
 * Persists any values the caller supplied first (a non-empty `authKey`,
 * `hostname`, `acceptRoutes`). A machine that needs a login and has no stored
 * key is refused with a 400 message telling the user to fill the key.
 * After `up`, `hostname` and `accept-routes` preferences are applied with
 * `tailscale set`, which (unlike `up` flags) does not demand the complete set
 * of settings.
 * @param credentials - the credentials service.
 * @param input - `{ authKey?, hostname?, acceptRoutes? }` from the form.
 * @param run - command runner (tests substitute a stub).
 * @returns the fresh status view.
 */
export async function connectTailscale(credentials, input = {}, run = activeRunner) {
  const patch = {}
  if (typeof input.authKey === "string" && input.authKey.trim() !== "") patch.authKey = input.authKey.trim()
  if (typeof input.hostname === "string") patch.hostname = input.hostname.trim()
  if (typeof input.acceptRoutes === "boolean") patch.acceptRoutes = input.acceptRoutes
  if (Object.keys(patch).length > 0) await writeTailscaleConfig(credentials, patch)

  const before = await readTailscaleState(run)
  if (before.installed === false) {
    throw new TailscaleError("未检测到 Tailscale CLI：请先安装 Tailscale 并确认 `tailscale` 命令可用")
  }
  const payload = await readPayload(credentials)
  const authKey = typeof payload.authKey === "string" ? payload.authKey : ""
  const needsLogin =
    before.backendState === "NeedsLogin" || before.backendState === "NoState" || before.backendState === "NeedsMachineAuth"
  if (needsLogin && authKey === "") {
    throw new TailscaleError("请先填写 Tailscale Auth Key（或使用 tailscale login 登录后再连接）", 400)
  }

  const up = await withAuthKeyFile(authKey, (keyArgument) =>
    run(keyArgument === undefined ? ["up"] : ["up", keyArgument]),
  )
  if (!up.ok) {
    throw new TailscaleError(redact(`tailscale up 失败：${describeFailure(up)}`, authKey))
  }

  const hostname = typeof payload.hostname === "string" ? payload.hostname.trim() : ""
  if (hostname !== "") {
    const setHostname = await run(["set", `--hostname=${hostname}`])
    if (!setHostname.ok) {
      throw new TailscaleError(redact(`tailscale set --hostname 失败：${describeFailure(setHostname)}`, authKey))
    }
  }
  const setRoutes = await run(["set", `--accept-routes=${payload.acceptRoutes !== false ? "true" : "false"}`])
  if (!setRoutes.ok) {
    throw new TailscaleError(redact(`tailscale set --accept-routes 失败：${describeFailure(setRoutes)}`, authKey))
  }

  return readTailscaleState(run)
}

/**
 * Disconnect (`tailscale down`) while keeping the login.
 * @param run - command runner.
 * @returns the fresh status view.
 */
export async function disconnectTailscale(run = activeRunner) {
  const result = await run(["down"])
  if (!result.ok) throw new TailscaleError(`tailscale down 失败：${describeFailure(result)}`)
  return readTailscaleState(run)
}

/**
 * Sign out (`tailscale logout`), removing the node's login.
 * @param run - command runner.
 * @returns the fresh status view.
 */
export async function logoutTailscale(run = activeRunner) {
  const result = await run(["logout"])
  if (!result.ok) throw new TailscaleError(`tailscale logout 失败：${describeFailure(result)}`)
  return readTailscaleState(run)
}
