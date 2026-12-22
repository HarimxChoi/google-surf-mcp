# Local Runtime Patch

The vendored Transformers.js 4.2.0 runtime receives an eight-replacement patch.

Six replacements fix pinned tokenizer discovery. Pipeline preflight and tokenizer metadata discovery
must forward `revision`, `cache_dir`, and `local_files_only`; otherwise a
revision-only offline cache can produce a pipeline with a null tokenizer.

Two replacements speed up the tokenizer. For every character it copied the rest of
the text before looking for a match, so long texts took quadratic time. It now
copies at most the length of the longest vocabulary entry. The tokens are the same.

The patch does not change model weights, pooling, normalization,
or inference precision. It does not enable remote fallback.

- Original SHA-256: `1dc55b57189c1e800d6a83e001d1a7fd999145b117805a686e16f327eb0eb177`
- Patched SHA-256: `c7905ed43855f71b6797867980ec601aaf63c68efaa830cd438a35efcf3e94ba`
- Reproduction: `node scripts/patch-transformers-revision.mjs`
- Regression test: `test/transformers.revision.test.ts`

The patch script is idempotent for this runtime and rejects unreviewed runtime
updates. Existing embedding fingerprints change so derived vectors can be
rebuilt without deleting source records. Startup build identity includes the
vendored runtime bytes.
