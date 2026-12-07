---
"@bananapus/nana-sdk-core": patch
---

Enforce a strict read-time and write-time allowlist in `isSafeTierMediaUri`, `tierMediaAssetUrl`, and `tierMediaImageUrl`. Untrusted schemes (`javascript:`, `vbscript:`, `blob:`, `http://`, `data:text/html`, custom schemes, protocol-relative and relative paths), IPFS path traversal, and active inline SVG payloads (including XML-namespaced tags and SMIL elements) are rejected.
