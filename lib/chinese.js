/**
 * Chinese detection and segmentation.
 *
 * The scanner needs two things: a reliable "does this text contain Chinese" test, and a way to
 * cut a file into the smallest pieces that may safely be handed to a translator. Cutting matters
 * because a plugin file mixes prose with code; translating a whole source line would let the
 * translator rewrite identifiers, paths and keywords.
 *
 * A segment therefore starts at a Han character and ends at the first character that is neither
 * Han, CJK punctuation, nor a plain ASCII word. Identifier-like words (`docs/DETAIL.md`, `UTF-8`,
 * `v2`, `API`) are treated as hard boundaries so a translation can never touch them.
 * @module @local/dsh-plugin-translator/chinese
 */

/** Unicode blocks that hold Han (Chinese) ideographs. */
const HAN_RANGES = [
  [0x3400, 0x4dbf], // CJK Unified Ideographs Extension A
  [0x4e00, 0x9fff], // CJK Unified Ideographs
  [0xf900, 0xfaff], // CJK Compatibility Ideographs
  [0x20000, 0x2fa1f], // CJK Unified Ideographs Extension B and beyond
]

/** CJK punctuation and full-width forms that belong to a Chinese phrase. */
const CJK_PUNCTUATION = /[　-〿！-･]/u

const ASCII_WORD = /[A-Za-z0-9]/
const ASCII_WORD_RUN = /[A-Za-z0-9]+(?:[._\-/][A-Za-z0-9]+)*/y

/**
 * Report whether a code point is a Han ideograph.
 * @param cp - Unicode code point.
 * @returns whether the code point is Han.
 */
export function isHanCodePoint(cp) {
  for (const [lo, hi] of HAN_RANGES) {
    if (cp >= lo && cp <= hi) return true
  }
  return false
}

/**
 * Report whether a single character is a Han ideograph.
 * @param ch - one character.
 * @returns whether the character is Han.
 */
export function isHan(ch) {
  const cp = ch.codePointAt(0)
  return cp !== undefined && isHanCodePoint(cp)
}

/**
 * Report whether text contains at least one Han character.
 * @param text - text to inspect.
 * @returns whether Chinese text is present.
 */
export function containsChinese(text) {
  for (const ch of text) {
    if (isHan(ch)) return true
  }
  return false
}

/**
 * Report whether an ASCII word is identifier-like and therefore must not be translated.
 * @param word - the ASCII word.
 * @returns whether the word is protected from translation.
 */
function isProtectedWord(word) {
  if (/[._\-/]/.test(word)) return true
  if (/\d/.test(word)) return true
  return word.length >= 2 && /[A-Z]/.test(word) && word === word.toUpperCase()
}

/**
 * Cut text into translatable segments.
 *
 * A segment starts at a Han character. It grows over CJK punctuation and plain ASCII words and
 * ends at a protected word, at any other character, or at the end of the text. Segments never
 * overlap and never contain code identifiers or file paths.
 * @param text - text to segment.
 * @returns the ordered segments with their offsets in `text`.
 */
export function findSegments(text) {
  const segments = []
  let start = -1
  let end = -1
  let open = false

  const flush = () => {
    if (open && start >= 0) {
      let s = start
      let e = end
      while (s < e && /\s/.test(text[s])) s += 1
      while (e > s && /\s/.test(text[e - 1])) e -= 1
      if (s < e) segments.push({ start: s, end: e, text: text.slice(s, e) })
    }
    open = false
    start = -1
    end = -1
  }

  let i = 0
  while (i < text.length) {
    const ch = text[i]

    if (isHan(ch)) {
      let j = i
      while (j < text.length && isHan(text[j])) j += 1
      if (!open) {
        flush()
        open = true
        start = i
      }
      end = j
      i = j
      continue
    }

    if (CJK_PUNCTUATION.test(ch)) {
      if (open) end = i + 1
      i += 1
      continue
    }

    if (ASCII_WORD.test(ch)) {
      ASCII_WORD_RUN.lastIndex = i
      const match = ASCII_WORD_RUN.exec(text)
      const word = match ? match[0] : ch
      if (isProtectedWord(word)) {
        flush()
        i += word.length
        continue
      }
      if (open) end = i + word.length
      i += word.length
      continue
    }

    if (ch === ' ' || ch === '\t') {
      if (open) {
        let j = i
        while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j += 1
        end = j
        i = j
        continue
      }
      i += 1
      continue
    }

    flush()
    i += 1
  }
  flush()

  return segments
}
