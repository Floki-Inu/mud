---
"@latticexyz/cli": patch
"@latticexyz/world": patch
---

Add fail-closed, compare-and-swap lifecycle support for World function routes and Systems. Deployments can now declare exact route replacements and selector removals, permanently retire stale Systems, and reconcile approved System ID renames atomically while rejecting unknown routing state before writes.
