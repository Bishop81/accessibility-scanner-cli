# Changelog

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
