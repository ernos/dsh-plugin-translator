/**
 * Translation backend.
 *
 * The plugin talks to the Python `translate` package through its `translate-cli` entry point. The
 * executable lives in a dedicated virtual environment next to the plugin, which the plugin
 * creates on first use; a `translate-cli` already on `PATH` is used as a fallback.
 *
 * Free translation providers rate-limit aggressively, so every call is classified when it fails,
 * retried with an exponential backoff and paced so that the provider is not hammered. A failure
 * that survives the retries is reported to the caller together with the place of the text that
 * could not be translated.
 * @module @local/dsh-plugin-translator/translator
 */

import { execFile } from 'node:child_process'
import { access, mkdir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, delimiter } from 'node:path'

/** How long a single translation call may take. */
const CALL_TIMEOUT_MS = 120_000

/** How long the virtual environment setup may take. */
const SETUP_TIMEOUT_MS = 600_000

/**
 * A translation call that failed.
 *
 * The `kind` tells the caller what happened, so the report can distinguish a provider that rate
 * limits the plugin from a broken installation.
 */
export class TranslationError extends Error {
  /**
   * @param message - human readable message.
   * @param options - error details.
   * @param options.kind - failure kind.
   * @param options.retryable - whether retrying can help.
   * @param options.raw - the raw output of the failed call.
   * @param options.attempts - how many calls were made.
   */
  constructor(message, { kind = 'unknown', retryable = false, raw = '', attempts = 1 } = {}) {
    super(message)
    this.name = 'TranslationError'
    this.kind = kind
    this.retryable = retryable
    this.raw = raw
    this.attempts = attempts
  }
}

/**
 * Reduce the output of a failed call to the line that explains the failure.
 *
 * The Python package prints a full traceback; the last line names the exception and is the part
 * worth showing in a report.
 * @param output - the captured stdout and stderr of the call.
 * @returns the short error message.
 */
export function summarizeFailure({ stderr = '', error = '' } = {}) {
  const lines = `${stderr}\n${error}`
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
  if (lines.length === 0) return 'the translation call failed'
  const exception = lines.filter(line => /^[A-Za-z_][\w.]*(Error|Exception|Warning)\b/.test(line)).pop()
  return exception ?? lines[lines.length - 1]
}

/**
 * Wait for a while.
 * @param ms - milliseconds to wait.
 * @returns a promise that resolves after the delay.
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Classify a failed translation call.
 * @param output - the captured stdout and stderr of the call.
 * @param output.stderr - standard error of the call.
 * @param output.error - the error reported by the process runner.
 * @param output.code - the exit code of the call.
 * @returns the failure kind and whether a retry can help.
 */
export function classifyFailure({ stderr = '', error = '', code = 1 } = {}) {
  const haystack = `${stderr}\n${error}`
  if (/429|too many requests|rate limit|ratelimit/i.test(haystack)) {
    return { kind: 'rate-limit', retryable: true }
  }
  if (/timed? ?out|timeout/i.test(haystack)) {
    return { kind: 'timeout', retryable: true }
  }
  if (/connection|network|temporarily|502|503|504|bad gateway|service unavailable/i.test(haystack)) {
    return { kind: 'network', retryable: true }
  }
  if (/traceback|exception|error/i.test(haystack)) {
    return { kind: 'provider', retryable: false }
  }
  return { kind: code === 0 ? 'unknown' : 'command', retryable: false }
}

/**
 * Create a pacer that keeps the provider from rate limiting the plugin.
 *
 * Every call waits at least `minIntervalMs` after the previous one, and a rate limit response
 * pauses all callers for `cooldownMs`.
 * @param options - pacer options.
 * @param options.minIntervalMs - minimum gap between two calls.
 * @param options.cooldownMs - pause after a rate limit.
 * @returns the pacer.
 */
export function createLimiter({ minIntervalMs = 200, cooldownMs = 15_000 } = {}) {
  let nextAllowed = 0
  let pausedUntil = 0
  return {
    /**
     * Wait until the next call may start.
     * @returns a promise that resolves when the caller may run.
     */
    async wait() {
      const now = Date.now()
      const start = Math.max(nextAllowed, pausedUntil)
      nextAllowed = Math.max(start, now) + minIntervalMs
      const delay = start - now
      if (delay > 0) await sleep(delay)
    },
    /**
     * Pause every caller after a rate limit.
     * @param ms - pause length in milliseconds.
     */
    cooldown(ms = cooldownMs) {
      pausedUntil = Math.max(pausedUntil, Date.now() + ms)
    },
  }
}

/**
 * Run a command and capture its output.
 * @param command - executable to run.
 * @param args - command arguments.
 * @param options - run options.
 * @param options.timeout - timeout in milliseconds.
 * @param options.input - optional standard input.
 * @returns the captured stdout and stderr.
 */
function run(command, args, { timeout, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(command, args, {
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      env: process.env,
    }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        error: error ? error.message : undefined,
      })
    })
    if (input !== undefined && child.stdin) {
      child.stdin.end(input)
    }
  })
}

/**
 * Report whether a path exists.
 * @param target - path to test.
 * @returns whether the path exists.
 */
async function exists(target) {
  try {
    await access(target, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Locate an executable on `PATH`.
 * @param name - executable name.
 * @returns the absolute path, or undefined when it is not installed.
 */
async function findOnPath(name) {
  const rawPath = process.env.PATH ?? ''
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
    : ['']
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue
    for (const extension of extensions) {
      const candidate = join(dir, name + extension)
      if (await exists(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * Build the path of the `translate-cli` executable inside a virtual environment.
 * @param venvDir - virtual environment directory.
 * @returns the executable path.
 */
function cliInVenv(venvDir) {
  return process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'translate-cli.exe')
    : join(venvDir, 'bin', 'translate-cli')
}

/**
 * Make sure a usable `translate-cli` is available.
 *
 * Order of preference: the plugin's own virtual environment, an executable already on `PATH`, and
 * finally a freshly created virtual environment with the `translate` package installed into it.
 * @param options - setup options.
 * @param options.venvDir - virtual environment directory.
 * @param options.python - Python interpreter used to create the environment.
 * @param options.autoInstall - whether the package may be installed on demand.
 * @param options.log - optional progress callback.
 * @returns the executable path and how it was obtained.
 */
export async function ensureTranslator({ venvDir, python = 'python3', autoInstall = true, log }) {
  const venvCli = cliInVenv(venvDir)
  if (await exists(venvCli)) {
    return { cli: venvCli, source: 'venv', venvDir }
  }

  const systemCli = await findOnPath('translate-cli')
  if (systemCli) {
    return { cli: systemCli, source: 'path', venvDir }
  }

  if (!autoInstall) {
    throw new Error(
      'translate-cli is not available and automatic installation is disabled. '
      + `Install the "translate" package yourself or set autoInstall: true. Expected: ${venvCli}`,
    )
  }

  await mkdir(venvDir, { recursive: true })
  log?.(`Creating a Python environment at ${venvDir}`)
  const created = await run(python, ['-m', 'venv', venvDir], { timeout: SETUP_TIMEOUT_MS })
  if (created.code !== 0) {
    throw new Error(`failed to create the Python environment: ${created.stderr || created.error}`)
  }

  const pip = process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'pip.exe')
    : join(venvDir, 'bin', 'pip')
  log?.('Installing the "translate" package')
  const installed = await run(pip, ['install', '--disable-pip-version-check', 'translate'], { timeout: SETUP_TIMEOUT_MS })
  if (installed.code !== 0) {
    throw new Error(`failed to install the "translate" package: ${installed.stderr || installed.error}`)
  }
  if (!(await exists(venvCli))) {
    throw new Error(`the "translate" package was installed but ${venvCli} is missing`)
  }
  return { cli: venvCli, source: 'installed', venvDir }
}

/**
 * Translate one Chinese segment into English.
 *
 * A failed call is retried with an exponential backoff when the failure looks temporary. A rate
 * limit also pauses every other caller, so a busy plugin does not make the provider angrier.
 * @param options - call options.
 * @param options.cli - the `translate-cli` executable.
 * @param options.text - the Chinese text.
 * @param options.provider - translation provider name.
 * @param options.timeout - timeout in milliseconds.
 * @param options.retries - how many extra attempts a temporary failure gets.
 * @param options.backoffMs - delay before the first retry; it doubles with every attempt.
 * @param options.limiter - shared pacer that spaces out the calls.
 * @param options.log - optional progress callback.
 * @returns the translated text.
 */
export async function translateSegment({
  cli,
  text,
  provider,
  timeout = CALL_TIMEOUT_MS,
  retries = 4,
  backoffMs = 2000,
  limiter,
  log,
}) {
  const args = ['-f', 'zh']
  if (provider) args.push('-p', provider)
  args.push(text, '-t', 'en', '-o')

  let lastError
  let attempts = 0
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    attempts += 1
    if (limiter) await limiter.wait()
    const result = await run(cli, args, { timeout })
    if (result.code === 0) {
      const translated = result.stdout.trim()
      if (translated) return translated
      lastError = new TranslationError('the translation provider returned an empty result', {
        kind: 'empty',
        retryable: attempt < retries,
        attempts,
      })
    } else {
      const raw = (result.stderr || result.error || '').trim()
      const classified = classifyFailure(result)
      lastError = new TranslationError(
        summarizeFailure(result) || `translate-cli exited with code ${result.code}`,
        { kind: classified.kind, retryable: classified.retryable && attempt < retries, raw, attempts },
      )
      if (classified.kind === 'rate-limit') {
        limiter?.cooldown()
        log?.('rate limited by the provider, waiting before the next attempt')
      }
    }
    if (!lastError.retryable) break
    const wait = backoffMs * (2 ** attempt)
    log?.(`translation failed (${lastError.kind}), retrying in ${Math.round(wait / 1000)}s`)
    await sleep(wait)
  }
  throw lastError ?? new TranslationError('the translation failed', { kind: 'unknown', attempts })
}
