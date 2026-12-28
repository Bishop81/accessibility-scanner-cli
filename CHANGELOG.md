# Changelog

## 0.3.0

- Contrast: see-through text is measured as it is painted. Text on stacked backgrounds, under or partly over another element, or with something painted in between is left for manual review instead of being guessed (scan engine revisions 8 to 10).
Security and correctness fixes. This is a minor version rather than a patch because some of
them can turn a build red that used to be green. Below 1.0, a minor version is where breaking
changes go, so `^0.2.4` does not pick it up. Unpinned `npx` does.

### A page that could not be scanned is no longer a pass

If a page never loaded (server down, wrong hostname, timeout, crash), the CLI printed the error,
then "Passed", and exited 0. A page that answered with an error such as 404 or 500 had its error
page scanned instead, and could pass too. Both now count as not scanned. The CLI prints which pages
were not scanned and exits **3**. This applies with `--fail-on none` too, and takes priority over
exit code 1 when a run has both violations and unscanned pages.

`--json` has three new fields next to `results`: `status` (`passed`, `violations` or
`notScanned`), `exitCode`, and `notScanned` (the list of URLs).

If a build starts failing with exit code 3, that page was not being checked before either.

Any answer of HTTP 400 or higher counts as an error page. A redirect is judged by the page it ends
on. If you mean to scan an error page, such as your own 404 page, use the new `--allow-http-errors`
option, or `allow-http-errors: true` in the GitHub Action.

### Sites with a strict content security policy can be scanned

A policy such as `script-src 'self'` used to block the scan itself. The CLI now runs its checks in a way
the policy does not block, and without switching the policy off, so the page is tested as visitors
see it. A page whose policy turns off all scripts (`sandbox`) cannot be tested. The CLI used to hang
on it. It now reports it as not scanned after about 30 seconds.

### Page text cannot control your terminal or CI log

The report prints text from the page. Control characters, hidden characters and line breaks are now removed
from it, so a page cannot send terminal codes or GitHub log commands. `--json` output is unchanged.

### Chrome runs with its sandbox

Chrome was started with its sandbox off, so a hostile page with a working browser exploit
could have reached your files. The sandbox is now on.

It cannot start when Chrome runs as root, which includes many containers. The CLI then stops
with exit code 2 and explains why. If you trust every page you scan, `--no-sandbox` or
`A11Y_NO_SANDBOX=1` turns the sandbox off, with a warning on each run. It is never turned off
for you.

### GitHub Action: inputs can no longer run as commands

`urls` and `fail-on` were pasted into a shell script, so a workflow that built a URL from a
branch name could be made to run commands. They are now passed as plain values. Several URLs
still work, separated by spaces or new lines. Each must start with `http://` or `https://`, and
`fail-on` must be one of its listed values. Options can no longer be passed through `urls`.

The Action also runs a fixed version of the CLI, from an empty folder. Before, it ran the newest version from
the checked-out code, where a pull request could plant a package with the same name and have it run
instead. If you set `CHROME_PATH` for the Action, use a full path.

This needs the `v0.3.0` tag of the Action. Older tags keep the old script and the newest CLI.

## 0.2.4

### axe-core is pinned exactly

The dependency was `^4.12.1`, so a fresh install picked up 4.13.0 while every one of
our own checkouts stayed on 4.12.1 — the lockfile pins it for us, and npm ignores a
lockfile when resolving dependencies for consumers. Anyone installing this package was
therefore running a different engine from the one we test against and from the hosted
scanner, and a scan diffed against a hosted report could be comparing two different
versions of axe without saying so.

Now `4.12.1` exactly. The engine moves when we move it deliberately, the same way the
scanner revision does. Verified: the pinned build is md5 18449473bb89c2bd026b0cf16971c64e,
identical to the copy the browser extension vendors.

## 0.2.0

### Scans now load the whole page before testing

Previously the scan ran as soon as the network went quiet, which meant it only ever saw
what was above the fold. Anything behind `loading="lazy"`, an `IntersectionObserver`, or a
scroll-triggered animation never rendered, so its problems were never reported.

The scan now scrolls the document to force that content in, waits for images, fonts and
entrance transitions, then runs axe.

**This will find more issues on the same page, and it may fail builds that passed on
0.1.0.** On one real site the count went from 3 colour-contrast violations to 12 —
identical colours throughout, the other nine simply had not loaded. Those nine were always
broken; the previous version could not see them.

If a pipeline starts failing after upgrading, the new findings are real. Raise
`--fail-on`, or pin `accessibility-scanner-cli@0.1.0` while you work through them.

Also fixed: text was sometimes measured part-way through a fade-in, reporting a colour at
an opacity no visitor ever sees.

### Slower, deliberately

Expect roughly 4s → 9s per page. The scroll pass is bounded at 12s and degrades to the old
behaviour on a page it cannot scroll, so a hostile or infinite-scroll page cannot hang a
build. Raise `--timeout` if you scan very large pages.
