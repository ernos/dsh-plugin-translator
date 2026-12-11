/**
 * The translation workflow: detect Chinese text, translate it, rewrite the files and report.
 * @module @local/dsh-plugin-translator/core
 */

import { writeFile } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'
import { containsChinese, findSegments } from './chinese.js'
import { collectFiles, isDirectory, readTextFile } from './scan.js'

/** Files whose contents are code or structured data; quotes and backslashes are escaped there. */
const CODE_EXTENSIONS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
  '.json', '.jsonc', '.json5', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
  '.html', '.htm', '.xml', '.css', '.scss', '.sass', '.less', '.vue', '.svelte', '.astro',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.php', '.sh', '.bash', '.zsh', '.ps1',
  '.env', '.properties',
])

/**
 * Report whether a file needs escaped replacements.
 * @param filePath - path of the file.
 * @returns whether quotes and backslashes must be escaped.
 */
function needsEscaping(filePath) {
  return CODE_EXTENSIONS.has(extname(filePath).toLowerCase())
}

/**
 * Prepare a translated string for insertion into a file.
 * @param text - translated text.
 * @param filePath - path of the file the text is written to.
 * @returns the text ready for insertion.
 */
function prepareReplacement(text, filePath) {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!needsEscaping(filePath)) return collapsed
  return collapsed.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * Find the 1-based line of an offset inside a text.
 * @param text - the whole file content.
 * @param offset - the character offset.
 * @returns the line number.
 */
function lineOf(text, offset) {
  let line = 1
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1
  }
  return line
}

/**
 * Run an async task over a list with a bounded number of parallel workers.
 * @param items - the work items.
 * @param limit - maximum number of workers.
 * @param worker - the task.
 * @returns the results in input order.
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * Find every file below a directory that holds Chinese text.
 * @param root - directory to scan.
 * @param options - scan options.
 * @param options.exclude - extra absolute paths to skip.
 * @param options.limit - maximum number of files to read.
 * @returns the scan result.
 */
export async function scanForChinese(root, { exclude = [], limit = 2000 } = {}) {
  const absoluteRoot = resolve(root)
  if (!(await isDirectory(absoluteRoot))) {
    throw new Error(`not a directory: ${absoluteRoot}`)
  }
  const excluded = new Set(exclude.map(entry => resolve(entry)))
  const { files, skipped } = await collectFiles(absoluteRoot, { limit })
  const hits = []
  let scannedFiles = 0
  for (const file of files) {
    if (excluded.has(file)) continue
    const text = await readTextFile(file)
    if (text === undefined) continue
    scannedFiles += 1
    if (!containsChinese(text)) continue
    const segments = findSegments(text)
    if (segments.length === 0) continue
    hits.push({ path: file, relativePath: relative(absoluteRoot, file), text, segments, jobs: [] })
  }
  return { root: absoluteRoot, scannedFiles, hits, skipped }
}

/**
 * Translate every Chinese segment of every file below a directory.
 *
 * Files are only written when the translation actually changed them, and the original content is
 * kept in memory so the report can show what was replaced.
 * @param options - workflow options.
 * @param options.root - directory to process.
 * @param options.dryRun - detect only, without translating or writing.
 * @param options.translate - translates one segment; returns the English text.
 * @param options.concurrency - number of parallel translation calls.
 * @param options.exclude - extra absolute paths to skip.
 * @param options.limit - maximum number of files to read.
 * @param options.retryPass - whether failed segments get a second, slower attempt.
 * @param options.retryDelayMs - pause before the second attempt.
 * @param options.log - optional progress callback.
 * @returns the workflow summary.
 */
export async function translatePlugin({
  root,
  dryRun = false,
  translate,
  concurrency = 4,
  exclude = [],
  limit = 2000,
  retryPass = true,
  retryDelayMs = 15_000,
  log,
}) {
  const scan = await scanForChinese(root, { exclude, limit })
  const summary = {
    root: scan.root,
    dryRun,
    scannedFiles: scan.scannedFiles,
    filesWithChinese: scan.hits.map(hit => hit.relativePath),
    changedFiles: [],
    translatedSegments: 0,
    failures: [],
    untranslated: [],
    remainingChinese: [],
    skippedDirectories: scan.skipped,
  }

  if (dryRun) return summary

  const jobs = []
  for (const hit of scan.hits) {
    for (const segment of hit.segments) {
      const job = { hit, segment, translated: undefined, error: undefined, kind: undefined, attempts: 0 }
      hit.jobs.push(job)
      jobs.push(job)
    }
  }

  const cache = new Map()

  /**
   * Translate one segment and remember what happened.
   * @param job - the segment to translate.
   * @returns the translated text, or undefined when the call failed.
   */
  async function translateJob(job) {
    const key = job.segment.text
    try {
      let translated = cache.get(key)
      if (translated === undefined) {
        translated = await translate(key)
        cache.set(key, translated)
      }
      job.attempts += 1
      if (containsChinese(translated)) {
        job.kind = 'still-chinese'
        job.translated = undefined
        return undefined
      }
      job.translated = translated
      job.kind = undefined
      job.error = undefined
      return translated
    } catch (error) {
      job.attempts += typeof error?.attempts === 'number' ? error.attempts : 1
      job.kind = typeof error?.kind === 'string' ? error.kind : 'failed'
      job.error = error instanceof Error ? error.message : String(error)
      job.translated = undefined
      return undefined
    }
  }

  await mapWithConcurrency(jobs, concurrency, job => translateJob(job))

  // A failed segment gets one more, slower attempt: rate limits usually clear after a pause.
  const failedJobs = jobs.filter(job => job.error !== undefined)
  if (retryPass && failedJobs.length > 0) {
    log?.(`${failedJobs.length} segment(s) failed, retrying them in ${Math.round(retryDelayMs / 1000)}s`)
    await new Promise(resolve => setTimeout(resolve, retryDelayMs))
    for (const job of failedJobs) {
      await translateJob(job)
    }
  }

  for (const job of jobs) {
    const line = lineOf(job.hit.text, job.segment.start)
    if (job.error !== undefined) {
      summary.failures.push({
        file: job.hit.relativePath,
        line,
        text: job.segment.text,
        error: job.error,
        kind: job.kind,
        attempts: job.attempts,
      })
      summary.remainingChinese.push({
        file: job.hit.relativePath,
        line,
        text: job.segment.text,
        reason: 'failed',
        kind: job.kind,
        error: job.error,
      })
      continue
    }
    if (job.kind === 'still-chinese') {
      summary.untranslated.push({
        file: job.hit.relativePath,
        line,
        text: job.segment.text,
        translated: cache.get(job.segment.text),
      })
      summary.remainingChinese.push({
        file: job.hit.relativePath,
        line,
        text: job.segment.text,
        reason: 'still-chinese',
      })
      continue
    }
    summary.translatedSegments += 1
  }

  const details = []
  for (const hit of scan.hits) {
    const applied = hit.jobs.filter(job => job.translated !== undefined)
    if (applied.length === 0) {
      details.push({ path: hit.relativePath, segments: hit.segments.map(s => s.text), replacements: [] })
      continue
    }
    let content = hit.text
    for (const job of applied.slice().reverse()) {
      const replacement = prepareReplacement(job.translated, hit.path)
      content = content.slice(0, job.segment.start) + replacement + content.slice(job.segment.end)
    }
    if (content === hit.text) {
      details.push({ path: hit.relativePath, segments: hit.segments.map(s => s.text), replacements: [] })
      continue
    }
    await writeFile(hit.path, content, 'utf8')
    summary.changedFiles.push(hit.relativePath)
    details.push({
      path: hit.relativePath,
      segments: hit.segments.map(s => s.text),
      replacements: applied.map(job => ({
        before: job.segment.text,
        after: job.translated,
      })),
      before: hit.text,
      after: content,
    })
  }

  summary.details = details
  return summary
}

/**
 * Build the Markdown report of a translation run.
 * @param summary - the workflow summary.
 * @param options - report options.
 * @param options.details - per-file details with the replaced segments.
 * @param options.generatedAt - ISO timestamp of the run.
 * @returns the Markdown report.
 */
export function buildReport(summary, { details = [], generatedAt } = {}) {
  const lines = []
  lines.push('# Chinese → English translation report')
  lines.push('')
  lines.push(`- Generated: ${generatedAt ?? new Date().toISOString()}`)
  lines.push(`- Target: \`${summary.root}\``)
  lines.push(`- Mode: ${summary.dryRun ? 'scan only (no file was modified)' : 'translated in place'}`)
  lines.push(`- Files scanned: ${summary.scannedFiles}`)
  lines.push(`- Files containing Chinese text: ${summary.filesWithChinese.length}`)
  lines.push(`- Files changed: ${summary.changedFiles.length}`)
  lines.push(`- Segments translated: ${summary.translatedSegments}`)
  lines.push(`- Failed segments: ${summary.failures.length}`)
  lines.push(`- Chinese segments left in the files: ${summary.remainingChinese.length}`)
  lines.push('')

  if (summary.filesWithChinese.length === 0) {
    lines.push('No Chinese text was found. Nothing to translate.')
    lines.push('')
    return lines.join('\n')
  }

  lines.push('## Files')
  lines.push('')
  lines.push('| File | Status | Segments | Chinese left |')
  lines.push('| --- | --- | --- | --- |')
  for (const detail of details) {
    const status = summary.dryRun
      ? 'Chinese found'
      : (summary.changedFiles.includes(detail.path) ? 'translated' : 'unchanged')
    const left = (summary.remainingChinese ?? []).filter(entry => entry.file === detail.path).length
    lines.push(`| \`${detail.path}\` | ${status} | ${detail.segments.length} | ${left} |`)
  }
  lines.push('')

  if (!summary.dryRun) {
    lines.push('## Replacements')
    lines.push('')
    for (const detail of details) {
      if (!detail.replacements?.length) continue
      lines.push(`### ${detail.path}`)
      lines.push('')
      for (const replacement of detail.replacements) {
        lines.push(`- **${replacement.before}**`)
        lines.push(`  → ${replacement.after}`)
      }
      lines.push('')
    }
  }

  if (summary.failures.length > 0) {
    lines.push('## Errors')
    lines.push('')
    lines.push('The translation provider refused some segments. Everything else was translated; the')
    lines.push('text listed below is still Chinese in the files.')
    lines.push('')
    for (const failure of summary.failures) {
      const kind = failure.kind ? ` (${failure.kind})` : ''
      const attempts = failure.attempts > 1 ? ` after ${failure.attempts} attempts` : ''
      lines.push(`- \`${failure.file}:${failure.line ?? '?'}\`${kind}: ${failure.error}${attempts}`)
      lines.push(`  - Chinese left: ${failure.text}`)
    }
    lines.push('')
  }

  if ((summary.remainingChinese ?? []).length > 0) {
    lines.push('## Remaining Chinese text')
    lines.push('')
    lines.push('| File | Line | Text | Reason |')
    lines.push('| --- | --- | --- | --- |')
    for (const entry of summary.remainingChinese) {
      const reason = entry.reason === 'failed'
        ? `translation failed${entry.kind ? ` (${entry.kind})` : ''}`
        : 'the provider returned Chinese text'
      lines.push(`| \`${entry.file}\` | ${entry.line ?? '?'} | ${entry.text} | ${reason} |`)
    }
    lines.push('')
  }

  if (summary.untranslated.length > 0) {
    lines.push('## Segments the provider left in Chinese')
    lines.push('')
    for (const entry of summary.untranslated) {
      lines.push(`- \`${entry.file}:${entry.line ?? '?'}\`: ${entry.text} → ${entry.translated}`)
    }
    lines.push('')
  }

  return lines.join('\n')
}

/**
 * Write the report next to the translated plugin.
 * @param options - report options.
 * @param options.root - target directory.
 * @param options.fileName - report file name.
 * @param options.content - report content.
 * @returns the absolute path of the written report.
 */
export async function writeReport({ root, fileName, content }) {
  const target = join(resolve(root), fileName)
  await writeFile(target, content, 'utf8')
  return target
}
