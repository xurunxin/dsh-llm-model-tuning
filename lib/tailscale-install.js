/**
 * One-click install and uninstall of the Tailscale client for
 * `dsh-llm-model-tuning`.
 *
 * The Host uses the platform's own package channel so the user does not have to
 * download and run an installer by hand:
 *
 * - Windows: `winget install --id Tailscale.Tailscale --exact --silent`. When
 *   winget is unavailable, the official MSI is downloaded and started through
 *   `Start-Process -Verb RunAs`, which shows the usual UAC prompt.
 * - macOS: Homebrew's `tailscale` cask (the Homebrew binary is looked up at its
 *   two standard prefixes).
 * - Linux: Tailscale's ` https://tailscale.com/install.sh` script through `sh`.
 *
 * Uninstall mirrors the same channel. Every result is a user-facing message;
 * failures carry the command's own stderr (bounded) as a `TailscaleError`.
 *
 * @module dsh-llm-model-tuning/tailscale-install
 */
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TailscaleError } from "./tailscale.js"

/** An install or uninstall may download hundreds of megabytes and wait on UAC. */
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000

/** The official Windows MSI "latest" URLs, per architecture. */
const WINDOWS_MSI_URL = {
  amd64: "https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi",
  arm64: "https://pkgs.tailscale.com/stable/tailscale-setup-latest-arm64.msi",
}

/**
 * Run one command and resolve its outcome without throwing.
 * @param command - executable.
 * @param args - argument vector.
 * @param timeoutMs - deadline.
 * @returns `{ ok, code, stdout, stderr }`.
 */
function runCommand(command, args, timeoutMs = INSTALL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: error === null,
          code: error === null ? 0 : typeof error.code === "number" ? error.code : null,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        })
      },
    )
  })
}

/**
 * Shorten one failed command's text for a user-facing message.
 * @param result - one `runCommand` outcome.
 * @returns one bounded line of diagnostic text.
 */
function detail(result) {
  const text = (result.stderr.trim() || result.stdout.trim() || "").replace(/\s+/g, " ")
  if (text === "") return `exit ${String(result.code ?? "?")}`
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

/**
 * The winget executable from the per-user WindowsApps directory, when present.
 * @param env - environment to read (`LOCALAPPDATA`).
 * @returns the absolute path, or undefined.
 */
export function findWinget(env = process.env) {
  const local = env.LOCALAPPDATA
  if (typeof local !== "string" || local === "") return undefined
  const candidate = join(local, "Microsoft", "WindowsApps", "winget.exe")
  return existsSync(candidate) ? candidate : undefined
}

/**
 * Homebrew's executable at one of its two standard prefixes, when present.
 * @returns the absolute path, or undefined.
 */
export function findBrew() {
  for (const candidate of ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * What the one-click install buttons would use on this platform, for the panel
 * to label them honestly.
 * @returns `{ supported, method }`.
 */
export function tailscaleInstallSupport() {
  if (process.platform === "win32") {
    return { supported: true, method: findWinget() === undefined ? "msi" : "winget" }
  }
  if (process.platform === "darwin") {
    const brew = findBrew() !== undefined
    return { supported: brew, method: "brew" }
  }
  if (process.platform === "linux") return { supported: true, method: "script" }
  return { supported: false, method: "manual" }
}

/**
 * Install Tailscale on Windows through winget, or the elevated official MSI.
 * @param options - injectable `run`, `fetchImpl`, `winget` for tests.
 * @param run - command runner.
 * @returns a user-facing success message.
 */
async function installWindows(options, run) {
  const winget = options.winget !== undefined ? options.winget : findWinget()
  if (winget !== undefined && winget !== null) {
    const result = await run(winget, [
      "install",
      "--id",
      "Tailscale.Tailscale",
      "--exact",
      "--silent",
      "--disable-interactivity",
      "--accept-package-agreements",
      "--accept-source-agreements",
    ])
    if (result.ok) return "已通过 winget 安装 Tailscale。"
    throw new TailscaleError(`winget 安装失败：${detail(result)}`)
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== "function") {
    throw new TailscaleError("当前运行环境不支持 fetch，无法下载 Tailscale 安装包", 502)
  }
  const arch = process.arch === "arm64" ? "arm64" : "amd64"
  const url = WINDOWS_MSI_URL[arch]
  let response
  try {
    response = await fetchImpl(url)
  } catch (error) {
    throw new TailscaleError(`下载 Tailscale 安装包失败：${error instanceof Error ? error.message : String(error)}`)
  }
  if (response.ok !== true) throw new TailscaleError(`下载 Tailscale 安装包失败：HTTP ${String(response.status)}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const directory = await mkdtemp(join(tmpdir(), "dsh-tailscale-install-"))
  const file = join(directory, "tailscale-setup.msi")
  try {
    await writeFile(file, bytes)
    const quoted = file.replaceAll("'", "''")
    const script =
      `$p = Start-Process -FilePath msiexec.exe -ArgumentList '/i','${quoted}','/qn','/norestart' ` +
      `-Verb RunAs -Wait -PassThru; exit $p.ExitCode`
    const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script])
    if (!result.ok) throw new TailscaleError(`Tailscale 安装失败：${detail(result)}`)
    return "已通过官方 MSI 安装 Tailscale（在 UAC 提示中确认后生效）。"
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/**
 * Install Tailscale on macOS through the Homebrew cask.
 * @param options - injectable `run`, `brew`.
 * @param run - command runner.
 * @returns a user-facing success message.
 */
async function installMac(options, run) {
  const brew = options.brew ?? findBrew()
  if (brew === undefined) {
    throw new TailscaleError(
      "未检测到 Homebrew，无法一键安装：请从 https://tailscale.com/download/mac 手动安装 Tailscale，或先安装 Homebrew。",
      400,
    )
  }
  const result = await run(brew, ["install", "--cask", "tailscale"])
  if (!result.ok) throw new TailscaleError(`brew 安装失败：${detail(result)}`)
  return "已通过 Homebrew 安装 Tailscale。"
}

/**
 * Install Tailscale on Linux through the official install script.
 * @param options - injectable `run`.
 * @param run - command runner.
 * @returns a user-facing success message.
 */
async function installLinux(options, run) {
  const result = await run("sh", ["-c", "curl -fsSL https://tailscale.com/install.sh | sh"])
  if (!result.ok) throw new TailscaleError(`Tailscale 安装脚本失败：${detail(result)}`)
  return "已通过官方安装脚本安装 Tailscale。"
}

/**
 * Uninstall Tailscale on Windows through winget, or the registry uninstaller.
 * @param options - injectable `run`, `winget`.
 * @param run - command runner.
 * @returns a user-facing success message.
 */
async function uninstallWindows(options, run) {
  const winget = options.winget !== undefined ? options.winget : findWinget()
  if (winget !== undefined && winget !== null) {
    const result = await run(winget, [
      "uninstall",
      "--id",
      "Tailscale.Tailscale",
      "--exact",
      "--silent",
      "--disable-interactivity",
    ])
    if (result.ok) return "已通过 winget 卸载 Tailscale。"
    throw new TailscaleError(`winget 卸载失败：${detail(result)}`)
  }

  // No winget: read the MSI product code from the uninstall registry and run
  // msiexec elevated. The PowerShell query prints one `{GUID}` line.
  const query =
    "Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'," +
    "'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | " +
    "Where-Object { $_.DisplayName -eq 'Tailscale' } | Sort-Object DisplayVersion -Descending | " +
    "Select-Object -First 1 -ExpandProperty UninstallString"
  const found = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query])
  const code = found.stdout.match(/\{[0-9A-Fa-f-]+\}/)?.[0]
  if (!found.ok || code === undefined) {
    throw new TailscaleError("未找到 winget，也没有找到 Tailscale 的卸载登记。请在 Windows 的 设置 → 应用 中卸载 Tailscale。", 400)
  }
  const script =
    `$p = Start-Process -FilePath msiexec.exe -ArgumentList '/x','${code}','/qn','/norestart' ` +
    `-Verb RunAs -Wait -PassThru; exit $p.ExitCode`
  const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script])
  if (!result.ok) throw new TailscaleError(`Tailscale 卸载失败：${detail(result)}`)
  return "已通过官方卸载程序卸载 Tailscale（在 UAC 提示中确认后生效）。"
}

/**
 * Uninstall Tailscale on macOS through the Homebrew cask.
 * @param options - injectable `run`, `brew`.
 * @param run - command runner.
 * @returns a user-facing success message.
 */
async function uninstallMac(options, run) {
  const brew = options.brew ?? findBrew()
  if (brew === undefined) {
    throw new TailscaleError("未检测到 Homebrew，无法一键卸载：请从 Tailscale 菜单或 应用程序 中手动卸载。", 400)
  }
  const result = await run(brew, ["uninstall", "--cask", "tailscale"])
  if (!result.ok) throw new TailscaleError(`brew 卸载失败：${detail(result)}`)
  return "已通过 Homebrew 卸载 Tailscale。"
}

/**
 * Uninstall Tailscale on Linux with the distribution's package manager.
 * @param options - injectable `run`.
 * @param run - command runner.
 * @returns a user-facing success message.
 */
async function uninstallLinux(options, run) {
  const script =
    "if command -v apt-get >/dev/null 2>&1; then apt-get remove -y tailscale; " +
    "elif command -v dnf >/dev/null 2>&1; then dnf remove -y tailscale; " +
    "elif command -v yum >/dev/null 2>&1; then yum remove -y tailscale; " +
    "elif command -v apk >/dev/null 2>&1; then apk del tailscale; " +
    "else echo 'no supported package manager' >&2; exit 1; fi"
  const result = await run("sh", ["-c", script])
  if (!result.ok) throw new TailscaleError(`Tailscale 卸载失败：${detail(result)}`)
  return "已通过系统包管理器卸载 Tailscale。"
}

/**
 * Install Tailscale with the platform's package channel.
 * @param options - injectable `platform`, `run`, `fetchImpl`, `winget`, `brew` for tests.
 * @returns a user-facing success message.
 */
export async function installTailscaleImpl(options = {}) {
  const platform = options.platform ?? process.platform
  const run = options.run ?? runCommand
  if (platform === "win32") return installWindows(options, run)
  if (platform === "darwin") return installMac(options, run)
  if (platform === "linux") return installLinux(options, run)
  throw new TailscaleError(`当前系统（${platform}）不支持一键安装 Tailscale，请手动安装。`, 400)
}

/**
 * Uninstall Tailscale with the platform's package channel.
 * @param options - injectable `platform`, `run`, `winget`, `brew` for tests.
 * @returns a user-facing success message.
 */
export async function uninstallTailscaleImpl(options = {}) {
  const platform = options.platform ?? process.platform
  const run = options.run ?? runCommand
  if (platform === "win32") return uninstallWindows(options, run)
  if (platform === "darwin") return uninstallMac(options, run)
  if (platform === "linux") return uninstallLinux(options, run)
  throw new TailscaleError(`当前系统（${platform}）不支持一键卸载 Tailscale，请手动卸载。`, 400)
}

/** Tests replace the whole install/uninstall operation with a recording stub. */
let testInstaller

/**
 * Replace the install/uninstall operations for tests; pass undefined to restore.
 * @param installer - `{ install, uninstall }` or undefined.
 */
export function setTailscaleInstaller(installer) {
  testInstaller = installer
}

/**
 * Install Tailscale (the route's `install` action).
 * @returns a user-facing success message.
 */
export async function installTailscale() {
  if (testInstaller !== undefined) return testInstaller.install()
  return installTailscaleImpl()
}

/**
 * Uninstall Tailscale (the route's `uninstall` action).
 * @returns a user-facing success message.
 */
export async function uninstallTailscale() {
  if (testInstaller !== undefined) return testInstaller.uninstall()
  return uninstallTailscaleImpl()
}
