## Summary
- Derive OpenCode cache-retention cases from the hydrated catalog instead of hard-coded model IDs.
- Test only OpenAI Completions entries that declare `supportsLongCacheRetention: false`.

Fixes #666.

## Verification
- `npm run check` — passed.
- `./test.sh` — passed after `npm run build:offline` and `npm --prefix packages/env run build:daemon`.
- `npm run test:build-gate` — passed. The repository script skipped its loader-resolver test by design and skipped the optional my-pi extension gate because no sibling checkout was present at its expected path.
