/**
 * Unit harness for the one-click Tailscale install/uninstall module
 * (`lib/tailscale-install.js`): the platform dispatch and the exact command
 * each branch builds, with an injected runner and fetch — no real installer is
 * downloaded or executed.
 *
 * Run: node test/tailscale-install.mjs
 */
import assert from "node:assert/strict"
import { installTailscaleImpl, tailscaleInstallSupport, uninstallTailscaleImpl } from "../lib/tailscale-install.js"
import { TailscaleError } from "../lib/tailscale.js"

const results = []
function check(name, fn) {
  results.push({ name, fn })
}

/** A runner that records every call and answers `answer` (or ok). */
function makeRun(answer = () => undefined) {
  const calls = []
  const run = async (command, args) => {
    calls.push({ command, args })
    return answer(command, args) ?? { ok: true, code: 0, stdout: "", stderr: "" }
  }
  return { run, calls }
}

check("the installer summary names a method on this platform", () => {
  const summary = tailscaleInstallSupport()
  assert.equal(typeof summary.supported, "boolean")
  assert.equal(typeof summary.method, "string")
})

check("Windows installs through winget with the packaged agreement and silence flags", async () => {
  const { run, calls } = makeRun()
  const message = await installTailscaleImpl({ platform: "win32", winget: "C:\\WindowsApps\\winget.exe", run })
  assert.match(message, /winget/)
  assert.deepEqual(calls[0].args.slice(0, 2), ["install", "--id"])
  for (const flag of ["--exact", "--silent", "--disable-interactivity", "--accept-package-agreements", "--accept-source-agreements"]) {
    assert.ok(calls[0].args.includes(flag), `winget got ${flag}`)
  }
})

check("a winget failure surfaces its stderr", async () => {
  const { run } = makeRun(() => ({ ok: false, code: 1, stdout: "", stderr: "winget: no package found" }))
  await assert.rejects(() => installTailscaleImpl({ platform: "win32", winget: "winget.exe", run }), (error) => {
    assert.ok(error instanceof TailscaleError)
    assert.match(error.message, /winget 安装失败/)
    assert.match(error.message, /no package found/)
    return true
  })
})

check("without winget, Windows downloads the official MSI and elevates msiexec", async () => {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(16) }
  }
  const { run, calls } = makeRun()
  const message = await installTailscaleImpl({ platform: "win32", winget: null, fetchImpl, run })
  assert.match(message, /MSI/)
  assert.match(urls[0], /^https:\/\/pkgs\.tailscale\.com\/stable\/tailscale-setup-latest-(amd64|arm64)\.msi$/)
  assert.equal(calls[0].command, "powershell.exe")
  const script = calls[0].args.join(" ")
  assert.match(script, /Start-Process/)
  assert.match(script, /msiexec\.exe/)
  assert.match(script, /\/i/)
  assert.match(script, /-Verb RunAs/)
})

check("a failed MSI download is a user-facing error", async () => {
  const fetchImpl = async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) })
  await assert.rejects(
    () => installTailscaleImpl({ platform: "win32", winget: null, fetchImpl, run: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }) }),
    /HTTP 404/,
  )
})

check("macOS installs through the Homebrew cask, and refuses without Homebrew", async () => {
  const { run, calls } = makeRun()
  await installTailscaleImpl({ platform: "darwin", brew: "/opt/homebrew/bin/brew", run })
  assert.deepEqual(calls[0].args, ["install", "--cask", "tailscale"])

  await assert.rejects(
    () => installTailscaleImpl({ platform: "darwin", brew: null, run }),
    (error) => error instanceof TailscaleError && error.status === 400,
  )
})

check("Linux runs Tailscale's install script", async () => {
  const { run, calls } = makeRun()
  await installTailscaleImpl({ platform: "linux", run })
  assert.equal(calls[0].command, "sh")
  assert.match(calls[0].args.join(" "), /tailscale\.com\/install\.sh/)
})

check("Windows uninstall uses winget, then the registry product code as a fallback", async () => {
  const winget = makeRun()
  await uninstallTailscaleImpl({ platform: "win32", winget: "winget.exe", run: winget.run })
  assert.deepEqual(winget.calls[0].args.slice(0, 2), ["uninstall", "--id"])
  assert.ok(winget.calls[0].args.includes("--silent"))

  const fallback = makeRun((command, args) => {
    if (args.join(" ").includes("UninstallString")) {
      return { ok: true, code: 0, stdout: "MsiExec.exe /X{795F9101-3A31-5313-82FC-13CFC9E0FE17}\r\n", stderr: "" }
    }
    return undefined
  })
  await uninstallTailscaleImpl({ platform: "win32", winget: null, run: fallback.run })
  assert.equal(fallback.calls.length, 2)
  assert.match(fallback.calls[1].args.join(" "), /\{795F9101-3A31-5313-82FC-13CFC9E0FE17\}/)
  assert.match(fallback.calls[1].args.join(" "), /\/x/)
})

check("macOS and Linux uninstall through their package managers", async () => {
  const mac = makeRun()
  await uninstallTailscaleImpl({ platform: "darwin", brew: "/opt/homebrew/bin/brew", run: mac.run })
  assert.deepEqual(mac.calls[0].args, ["uninstall", "--cask", "tailscale"])

  const linux = makeRun()
  await uninstallTailscaleImpl({ platform: "linux", run: linux.run })
  assert.equal(linux.calls[0].command, "sh")
  assert.match(linux.calls[0].args.join(" "), /apt-get remove/)
})

check("an unsupported platform is a 400 message, not a crash", async () => {
  await assert.rejects(
    () => installTailscaleImpl({ platform: "freebsd", run: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }) }),
    (error) => error instanceof TailscaleError && error.status === 400,
  )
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
