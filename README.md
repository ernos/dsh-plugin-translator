# Plugin translator

A DeepSeek Harness plugin that translates a plugin from Chinese into English.

It scans a plugin directory for Han characters, translates every Chinese fragment with the Python
[`translate`](https://pypi.org/project/translate/) package, rewrites the affected files in place and
writes a Markdown report that names every changed file and every replacement.

## What it does

- **Detection** — every text file below the target directory is read and checked for Han
  characters. Identifier-like words (`docs/DETAIL.md`, `UTF-8`, `API`) are treated as hard
  boundaries, so a translation can never rewrite code identifiers or file paths.
- **Translation** — each Chinese fragment is translated with `translate-cli -f zh -t en -o`, one
  call per fragment, with a small amount of parallelism and a per-fragment cache.
- **Rewrite** — a file is written only when the translation actually changed it. Inside code and
  structured data files, quotes and backslashes in the translation are escaped.
- **Report** — `TRANSLATION_REPORT.md` is written into the target directory with the scanned file
  count, every changed file, and every before/after pair. A dry run writes the same report without
  touching any file.

## Tools

| Tool | Purpose |
| --- | --- |
| `scan_chinese_text` | List the files and fragments that contain Chinese text; changes nothing. |
| `translate_plugin` | Translate the Chinese text, rewrite the files and write the report. |

The `/translate-plugin <plugin directory>` command does the same as `translate_plugin`.

## Setup

The plugin needs the Python `translate` package. On first use it looks for `translate-cli` in

1. the plugin's own virtual environment (`<plugin>/.venv-translate`, or `DSH_TRANSLATOR_VENV`),
2. `PATH`,
3. and otherwise creates a virtual environment and installs the package with `pip`.

To create it by hand:

```bash
python3 -m venv .venv-translate
.venv-translate/bin/pip install translate
```

## Configuration

The plugin row accepts these optional settings:

| Setting | Default | Meaning |
| --- | --- | --- |
| `venvDir` | `<plugin>/.venv-translate` | Directory of the Python environment that holds `translate-cli`. |
| `python` | `python3` | Interpreter used to create the environment. |
| `autoInstall` | `true` | Whether the package may be installed on demand. |
| `provider` | provider default | Translation provider passed to `translate-cli -p`. |
| `concurrency` | `4` | Number of parallel translation calls. |
| `reportFileName` | `TRANSLATION_REPORT.md` | Name of the report file written into the target directory. |

## Limitations

- Machine translation is not a substitute for a human pass over user-facing copy.
- Only text files with known extensions are scanned; binaries, lock files and generated output are
  skipped.
- A fragment whose translation still contains Chinese characters is left untouched and listed in
  the report.
