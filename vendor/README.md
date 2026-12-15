<!-- SPDX-License-Identifier: MIT -->
# Pinned built upstream artifact

`shing.wong-sure-store-0.6.1.tgz` is the built npm tarball of
`@shing.wong/sure-store@0.6.1` from upstream commit
`01e8a2da835a5ae5b03480ee6caaca6af291eaf9` (MIT). Upstream added the
`tree-table`, `split-line-editor` and `approval-banner` catalog YAMLs and the
`SURE_STORE_CONTRACTS` packaged-host contract path after `0.6.0`; publishing
`0.6.1` to npm is staged awaiting registry approval, so this distribution
artifact pins the exact built package for reproducible CI. Replace the
`file:` dependency with `^0.6.1` once the npm release is approved.
