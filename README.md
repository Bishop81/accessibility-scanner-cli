# accessibility-scanner-cli

Run real **axe-core WCAG** accessibility checks on any URL — from your terminal or CI.
Fails the build on new violations, so accessibility can't silently regress.
Uses your **system Chrome** (via `playwright-core`, no bundled-browser download).

It scrolls the page before testing, so **lazy-loaded content gets checked** instead of
silently skipped. Most scanners test whatever was above the fold; on one real site that was
the difference between reporting 3 contrast violations and 12.

It also resolves color-contrast that axe leaves as "needs review" when text sits on a
**CSS gradient**: a gradient is defined by its stops, so the worst-case contrast is at one
of them — the CLI measures there and returns a real pass/fail.

> **Upgrading from 0.1.x?** 0.2.0 sees more of each page and so finds more issues. It can
> fail a build that previously passed — the new findings are real, they were just invisible
> before. See [CHANGELOG.md](CHANGELOG.md).

By [accessibilityscanner.app](https://accessibilityscanner.app) — save history & monitor
sites for regressions in the cloud.

## Install

```bash
npm i -g accessibility-scanner-cli      # or: npx accessibility-scanner-cli <url>
```

## Use

```bash
a11y-scan https://example.com
a11y-scan https://example.com https://example.com/pricing --fail-on critical
a11y-scan https://example.com --json > report.json
```

The exit code tells CI what happened:

| Exit code | Meaning |
|---|---|
| `0` | Every page was scanned and nothing reached the `--fail-on` level (default `serious`) |
| `1` | Violations at or above the `--fail-on` level |
| `2` | Wrong options, or Chrome could not start |
| `3` | At least one page did not load, answered with HTTP 400 or higher, or could not be tested, so there is no result for it. Applies with `--fail-on none` too, and wins over `1` |

`--json` carries the same answer in `status` (`passed`, `violations`, `notScanned`), `exitCode`
and `notScanned` (the URLs), next to `results`. Each result has its `httpStatus`, and an `error` if it was
not scanned. A redirect is judged by the page it ends on.

| Option | Default | |
|---|---|---|
| `--fail-on <level>` | `serious` | `minor` · `moderate` · `serious` · `critical` · `none` |
| `--json` | off | machine-readable output |
| `--chrome <path>` | `chrome` channel | or set `CHROME_PATH` |
| `--timeout <secs>` | `30` | per-page navigation timeout |
| `--allow-http-errors` | off | scan pages that answer with HTTP 400 or higher, such as your own 404 page |
| `--no-sandbox` | off | run Chrome without its sandbox, or set `A11Y_NO_SANDBOX=1` |

### Root and containers

Chrome runs with its sandbox, which keeps a hostile page away from your files. The sandbox cannot
start as root, or in some containers. The CLI then exits with code 2 and says so. Run as a normal
user if you can. If you trust every page you scan, turn the sandbox off with `--no-sandbox`
or `A11Y_NO_SANDBOX=1`. In a GitHub workflow, set the variable under `env:`.

Each page is scrolled before testing so lazy content renders, which costs a few seconds
(roughly 4s → 9s per page). The pass is bounded at 12s and is skipped on pages that cannot
be scrolled, so it can never hang a build.

## GitHub Action

```yaml
# .github/workflows/accessibility.yml
name: Accessibility
on: [pull_request]
jobs:
  a11y:
    runs-on: ubuntu-latest   # ships Google Chrome
    steps:
      - uses: Bishop81/accessibility-scanner-cli@v0.3.0
        with:
          urls: https://staging.example.com
          fail-on: serious
```

For several pages, separate the URLs with spaces or new lines. Each must start with `http://` or
`https://`.

To scan your own error page on purpose, add `allow-http-errors: true`.

Prefer plain `npx`? `- run: npx --yes accessibility-scanner-cli <url> --fail-on serious`.

## Why
Overlay widgets fake compliance; this tells the truth. Automated checks cover the
machine-testable subset of WCAG — the rest still needs a human, and we never claim
otherwise. For multi-page audits, scheduled monitoring, regression alerts, and shareable
reports, see [accessibilityscanner.app](https://accessibilityscanner.app).

## License
MIT
