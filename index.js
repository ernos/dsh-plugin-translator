/**
 * Host plugin: translate a DSH plugin from Chinese into English.
 *
 * The plugin scans a directory for Han characters, translates every Chinese segment with the
 * Python `translate` package (`translate-cli`), rewrites the files in place and writes a Markdown
 * report that names every changed file and every replacement.
 * @module @local/dsh-plugin-translator
 */

import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildReport, scanForChinese, translatePlugin, writeReport } from './lib/core.js'
import { createLimiter, ensureTranslator, translateSegment } from './lib/translator.js'

export const name = 'plugin-translator'

export const inject = ['tools']

/** Directory of the installed plugin; the default virtual environment lives next to it. */
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

/** Default report file name written into the translated directory. */
const DEFAULT_REPORT_FILE = 'TRANSLATION_REPORT.md'

/** Longest tool call the plugin asks the runtime to allow. */
const TOOL_TIMEOUT_MS = 15 * 60 * 1000

/**
 * Read the plugin settings from the row configuration, the environment and the defaults.
 * @param config - the raw row configuration.
 * @returns the effective settings.
 */
function resolveSettings(config) {
  const raw = (config && typeof config === 'object') ? config : {}
  const number = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback)
  return {
    venvDir: typeof raw.venvDir === 'string' && raw.venvDir.length > 0
      ? raw.venvDir
      : (process.env.DSH_TRANSLATOR_VENV ?? join(PLUGIN_DIR, '.venv-translate')),
    python: typeof raw.python === 'string' && raw.python.length > 0 ? raw.python : 'python3',
    autoInstall: raw.autoInstall !== false,
    provider: typeof raw.provider === 'string' && raw.provider.length > 0 ? raw.provider : undefined,
    concurrency: Math.max(1, Math.min(16, Math.round(number(raw.concurrency, 4)))),
    maxRetries: Math.max(0, Math.min(10, Math.round(number(raw.maxRetries, 4)))),
    backoffMs: Math.max(250, Math.round(number(raw.backoffMs, 2000))),
    minIntervalMs: Math.max(0, Math.round(number(raw.minIntervalMs, 200))),
    cooldownMs: Math.max(1000, Math.round(number(raw.cooldownMs, 15000))),
    retryDelayMs: Math.max(1000, Math.round(number(raw.retryDelayMs, 15000))),
    reportFileName: typeof raw.reportFileName === 'string' && raw.reportFileName.length > 0
      ? raw.reportFileName
      : DEFAULT_REPORT_FILE,
  }
}

/**
 * Turn a user supplied path into an absolute path.
 * @param target - the path from the tool arguments.
 * @returns the absolute path.
 */
function absolutePath(target) {
  const text = String(target ?? '').trim()
  if (text.length === 0) throw new Error('path must not be empty')
  return isAbsolute(text) ? resolve(text) : resolve(process.cwd(), text)
}

/**
 * Create the translator on first use and reuse it afterwards.
 * @param settings - the effective plugin settings.
 * @returns a promise for the translator.
 */
let translatorPromise
function getTranslator(settings) {
  translatorPromise ??= ensureTranslator({
    venvDir: settings.venvDir,
    python: settings.python,
    autoInstall: settings.autoInstall,
    log,
  })
  return translatorPromise
}

/**
 * Create the shared pacer on first use and reuse it afterwards.
 *
 * The pacer spaces the calls out and pauses every caller when the provider rate limits the plugin.
 * @param settings - the effective plugin settings.
 * @returns the pacer.
 */
let limiterPromise
function getLimiter(settings) {
  limiterPromise ??= Promise.resolve(createLimiter({
    minIntervalMs: settings.minIntervalMs,
    cooldownMs: settings.cooldownMs,
  }))
  return limiterPromise
}

/**
 * Log a progress message.
 * @param message - the message.
 */
function log(message) {
  console.log(`[plugin-translator] ${message}`)
}

/**
 * Render the scan result for the model.
 * @param value - the scan result.
 * @returns the rendered text.
 */
function renderScan(value) {
  if (value.filesWithChinese.length === 0) {
    return `Scanned ${value.scannedFiles} files under ${value.root}. No Chinese text was found.`
  }
  const lines = [`Scanned ${value.scannedFiles} files under ${value.root}.`, '', 'Files with Chinese text:']
  for (const file of value.filesWithChinese) {
    lines.push(`- ${file.path} (${file.segments.length} segment${file.segments.length === 1 ? '' : 's'})`)
    for (const segment of file.segments.slice(0, 5)) {
      lines.push(`  · ${segment}`)
    }
    if (file.segments.length > 5) lines.push(`  · … ${file.segments.length - 5} more`)
  }
  return lines.join('\n')
}

/**
 * Render the translation result for the model.
 * @param value - the translation result.
 * @returns the rendered text.
 */
function renderTranslation(value) {
  const lines = []
  lines.push(value.dryRun
    ? `Scan only: ${value.filesWithChinese.length} of ${value.scannedFiles} files under ${value.root} contain Chinese text.`
    : `Translated ${value.translatedSegments} Chinese segment${value.translatedSegments === 1 ? '' : 's'} in ${value.changedFiles.length} file${value.changedFiles.length === 1 ? '' : 's'}.`)
  if (value.changedFiles.length > 0) {
    lines.push('')
    lines.push('Changed files:')
    for (const file of value.changedFiles) lines.push(`- ${file}`)
  }
  if (value.failures.length > 0) {
    lines.push('')
    lines.push(`ERRORS: ${value.failures.length} segment${value.failures.length === 1 ? '' : 's'} could not be translated (the provider refused them). The rest of the plugin was translated; the text below is still Chinese:`)
    for (const failure of value.failures) lines.push(`- ${failure}`)
  }
  if (value.remainingChinese.length > 0) {
    lines.push('')
    lines.push(`Remaining Chinese text (${value.remainingChinese.length}):`)
    for (const entry of value.remainingChinese) lines.push(`- ${entry}`)
  }
  lines.push('')
  lines.push(`Report: ${value.reportPath}`)
  return lines.join('\n')
}

/**
 * Register the translation tools and the slash command.
 * @param ctx - the plugin context.
 * @param config - the plugin row configuration.
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config)

  ctx.tools.register({
    name: 'scan_chinese_text',
    description: 'Scan a plugin directory for Chinese (Han) characters and list the files and text fragments that contain them, without changing anything.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path of the plugin directory to scan.',
        },
        maxFiles: {
          type: 'integer',
          description: 'Maximum number of files to read (default 2000).',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          root: { type: 'string' },
          scannedFiles: { type: 'integer' },
          filesWithChinese: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                segments: { type: 'array', items: { type: 'string' } },
              },
              required: ['path', 'segments'],
              additionalProperties: false,
            },
          },
        },
        required: ['root', 'scannedFiles', 'filesWithChinese'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: renderScan(value) }],
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    async execute(args) {
      const root = absolutePath(args.path)
      const scan = await scanForChinese(root, { limit: args.maxFiles })
      return {
        root: scan.root,
        scannedFiles: scan.scannedFiles,
        filesWithChinese: scan.hits.map(hit => ({
          path: hit.relativePath,
          segments: hit.segments.map(segment => segment.text),
        })),
      }
    },
    presentCall(args) {
      return { card: 'generic', title: 'Scan Chinese text', rawInput: args.path }
    },
    presentResult() {
      return { card: 'generic' }
    },
  })

  ctx.tools.register({
    name: 'translate_plugin',
    description: 'Translate a plugin directory from Chinese into English: detect Han characters, translate every Chinese fragment with the Python "translate" package, rewrite the files in place and write a Markdown report of every changed file.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path of the plugin directory to translate.',
        },
        dryRun: {
          type: 'boolean',
          description: 'Only detect Chinese text and write the report; do not modify any file.',
        },
        reportFileName: {
          type: 'string',
          description: 'Name of the report file written into the directory (default TRANSLATION_REPORT.md).',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          root: { type: 'string' },
          dryRun: { type: 'boolean' },
          scannedFiles: { type: 'integer' },
          filesWithChinese: { type: 'array', items: { type: 'string' } },
          changedFiles: { type: 'array', items: { type: 'string' } },
          translatedSegments: { type: 'integer' },
          failures: { type: 'array', items: { type: 'string' } },
          remainingChinese: { type: 'array', items: { type: 'string' } },
          reportPath: { type: 'string' },
        },
        required: ['root', 'dryRun', 'scannedFiles', 'filesWithChinese', 'changedFiles', 'translatedSegments', 'failures', 'remainingChinese', 'reportPath'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: renderTranslation(value) }],
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    async execute(args) {
      const root = absolutePath(args.path)
      const reportFileName = typeof args.reportFileName === 'string' && args.reportFileName.length > 0
        ? args.reportFileName
        : settings.reportFileName
      const reportPath = join(root, reportFileName)
      const dryRun = args.dryRun === true
      const translator = await getTranslator(settings)
      const limiter = await getLimiter(settings)
      const summary = await translatePlugin({
        root,
        dryRun,
        concurrency: settings.concurrency,
        exclude: [reportPath],
        retryDelayMs: settings.retryDelayMs,
        log,
        translate: text => translateSegment({
          cli: translator.cli,
          text,
          provider: settings.provider,
          retries: settings.maxRetries,
          backoffMs: settings.backoffMs,
          limiter,
          log,
        }),
      })
      const report = buildReport(summary, { details: summary.details ?? [] })
      const written = await writeReport({ root, fileName: reportFileName, content: report })
      return {
        root: summary.root,
        dryRun: summary.dryRun,
        scannedFiles: summary.scannedFiles,
        filesWithChinese: summary.filesWithChinese,
        changedFiles: summary.changedFiles,
        translatedSegments: summary.translatedSegments,
        failures: summary.failures.map(failure => `${failure.file}:${failure.line} (${failure.kind}): ${failure.error}`),
        remainingChinese: (summary.remainingChinese ?? []).map(entry => `${entry.file}:${entry.line}: ${entry.text}`),
        reportPath: written,
      }
    },
    presentCall(args) {
      return { card: 'generic', title: 'Translate plugin to English', rawInput: args.path }
    },
    presentResult(_args, value) {
      return {
        card: 'generic',
        title: `Translate to English (${value.changedFiles.length} file${value.changedFiles.length === 1 ? '' : 's'})`,
      }
    },
  })

  const commands = (() => {
    try {
      return ctx.get('commands')
    } catch {
      return undefined
    }
  })()
  commands?.register({
    name: 'translate-plugin',
    description: 'Translate a plugin directory from Chinese into English and report the changed files.',
    input: { hint: '<plugin directory>' },
    async handler(invocation) {
      const raw = String(invocation?.rawInput ?? '').trim()
      if (raw.length === 0) {
        return { kind: 'error', text: 'Usage: /translate-plugin <plugin directory>' }
      }
      try {
        const root = absolutePath(raw)
        const translator = await getTranslator(settings)
        const limiter = await getLimiter(settings)
        const reportPath = join(root, settings.reportFileName)
        const summary = await translatePlugin({
          root,
          concurrency: settings.concurrency,
          exclude: [reportPath],
          retryDelayMs: settings.retryDelayMs,
          log,
          translate: text => translateSegment({
            cli: translator.cli,
            text,
            provider: settings.provider,
            retries: settings.maxRetries,
            backoffMs: settings.backoffMs,
            limiter,
            log,
          }),
        })
        const report = buildReport(summary, { details: summary.details ?? [] })
        const written = await writeReport({ root, fileName: settings.reportFileName, content: report })
        const files = summary.changedFiles.length > 0 ? summary.changedFiles.map(file => `- ${file}`).join('\n') : '- (no file was changed)'
        const remaining = (summary.remainingChinese ?? []).map(entry => `- ${entry.file}:${entry.line}: ${entry.text}`)
        const lines = [
          `Translated ${summary.translatedSegments} Chinese segment(s) in ${summary.changedFiles.length} file(s).`,
          '',
          files,
        ]
        if (summary.failures.length > 0) {
          lines.push('')
          lines.push(`ERRORS: ${summary.failures.length} segment(s) could not be translated.`)
          for (const failure of summary.failures) {
            lines.push(`- ${failure.file}:${failure.line} (${failure.kind}): ${failure.error}`)
          }
        }
        if (remaining.length > 0) {
          lines.push('')
          lines.push(`Remaining Chinese text (${remaining.length}):`)
          lines.push(...remaining)
        }
        lines.push('')
        lines.push(`Report: ${written}`)
        return { kind: 'success', text: lines.join('\n') }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}
