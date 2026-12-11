/**
 * Directory walking and file filtering for the translator.
 *
 * Only text files that a plugin actually ships are considered: source, documentation, locale and
 * configuration files. Generated output, dependency trees and lock files are skipped, because
 * rewriting them would break the build without improving the plugin.
 * @module @local/dsh-plugin-translator/scan
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, extname, basename } from 'node:path'

/** File extensions whose contents may hold translatable prose. */
const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.text', '.rst',
  '.json', '.jsonc', '.json5',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.properties', '.env',
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
  '.vue', '.svelte', '.astro',
  '.html', '.htm', '.xml', '.svg', '.css', '.scss', '.sass', '.less',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.php', '.sh', '.bash', '.zsh', '.ps1',
])

/** Directory names that never contain hand-written prose. */
const SKIPPED_DIRECTORIES = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.output', '.cache', '.turbo', '.parcel-cache',
  '.venv', 'venv', 'env', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.idea', '.vscode', '.gradle', '.terraform', 'vendor', 'site-packages',
])

/** File names that are machine generated or that carry no prose. */
const SKIPPED_FILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json',
  'poetry.lock', 'Pipfile.lock', 'Cargo.lock', 'composer.lock', 'go.sum',
  '.DS_Store', 'Thumbs.db',
])

/**
 * Report whether a path names a file the scanner should read.
 * @param filePath - absolute or relative path of the file.
 * @returns whether the file is a candidate.
 */
export function isCandidateFile(filePath) {
  const name = basename(filePath)
  if (SKIPPED_FILES.has(name)) return false
  if (name.endsWith('.min.js') || name.endsWith('.min.css')) return false
  if (name.endsWith('.map')) return false
  if (name.startsWith('.')) return false
  return TEXT_EXTENSIONS.has(extname(name).toLowerCase())
}

/**
 * Read a file and report whether it holds UTF-8 text.
 * @param filePath - absolute path of the file.
 * @returns the file content, or undefined when the file is binary or unreadable.
 */
export async function readTextFile(filePath) {
  let buffer
  try {
    buffer = await readFile(filePath)
  } catch {
    return undefined
  }
  if (buffer.length === 0) return ''
  // A NUL byte in the head of the file marks it as binary.
  const head = buffer.subarray(0, Math.min(buffer.length, 8192))
  if (head.includes(0)) return undefined
  const text = buffer.toString('utf8')
  // Reject content that lost its encoding: the replacement character means invalid UTF-8.
  if (text.includes('�')) return undefined
  return text
}

/**
 * Collect every candidate file under a directory.
 * @param root - directory to walk.
 * @param options - walk options.
 * @param options.limit - maximum number of files to collect.
 * @returns the absolute file paths and the list of skipped directories.
 */
export async function collectFiles(root, { limit = 2000 } = {}) {
  const files = []
  const skipped = []

  const walk = async (dir) => {
    if (files.length >= limit) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= limit) return
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name) || entry.name.startsWith('.')) {
          skipped.push(relative(root, full))
          continue
        }
        await walk(full)
        continue
      }
      if (!entry.isFile()) continue
      if (!isCandidateFile(full)) continue
      files.push(full)
    }
  }

  await walk(root)
  files.sort()
  return { files, skipped }
}

/**
 * Report whether a path exists and is a directory.
 * @param target - path to test.
 * @returns whether the path is a directory.
 */
export async function isDirectory(target) {
  try {
    const info = await stat(target)
    return info.isDirectory()
  } catch {
    return false
  }
}
