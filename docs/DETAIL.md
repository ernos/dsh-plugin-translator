# Plugin translator

Translates a plugin from Chinese into English, rewrites the files and reports every change.

## Usage

Ask the agent to translate a plugin directory, or call the tool directly:

- `translate_plugin` with `path` (the plugin directory) and an optional `dryRun`.
- `scan_chinese_text` with `path` to list the Chinese fragments without changing anything.
- The slash command `/translate-plugin <plugin directory>` does the same as `translate_plugin`.

## What happens

1. Every text file below the directory is read and scanned for Han characters.
2. Each Chinese fragment is translated with `translate-cli -f zh -t en -o` from the Python
   `translate` package.
3. Files whose content actually changed are rewritten in place; quotes and backslashes are escaped
   inside code and structured data files.
4. `TRANSLATION_REPORT.md` is written into the directory with the scanned file count, every changed
   file and every before/after pair.

## Requirements

The Python `translate` package must be reachable. The plugin uses `<plugin>/.venv-translate` when it
exists, then a `translate-cli` on `PATH`, and otherwise creates the environment and installs the
package on first use.

## Limitations

Machine translation is not a substitute for a human pass over user-facing copy. Fragments whose
translation still contains Chinese characters are left untouched and listed in the report.
