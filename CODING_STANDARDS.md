# Coding Standards (Review Stage)

Judgement rules for Critic and PR review on `dsh-media-library`. Mechanical checks (hardcoded colors, native `<select>`, external imports, typechecks) belong in `scripts/verify.sh`, not here.

## 1. Symmetric Write-Protection Guards

When adding a guard that refuses to overwrite or destroy user-managed data (such as `--force` imports, merges, or cleanup), check **both directions**:
- Existing records matched by the incoming payload (by both canonical key / `normalized_name` and `legacy_ids` mapping).
- State currently attached to the existing records about to be replaced or removed (e.g., edited/archived/merged tags linked to old media rows, even if those tags disappeared from the new source snapshot).

## 2. Zero Silent Bypass on Security Boundaries

When a helper enforces a Host security invariant (such as `stagingDir` or allowlisted `media_roots` containment) and is callable from both RPC and internal code/tests, require the boundary input unconditionally. Do not skip validation when an optional parameter is `undefined`.

## 3. Filesystem vs Config Path Contract

All path normalization, joining, and validation across Host and Client goes through the single pure function `normalizePath(...parts)` in `src/domain/paths.ts`:
- **Unified `/` output & exact case**: Accepts Windows `\` or POSIX `/` on input, always outputs `/`, preserves original case (never apply `.toLowerCase()` case folding to paths), and preserves raw leading/trailing spaces on non-blank segments verbatim.
- **Filesystem filenames & relative paths** (`media_files.relative_path`, staging `relativePath`): pass raw strings verbatim into `normalizePath(...)` without trimming outer spaces so leading/trailing spaces cannot silently redirect operations to a sibling file.
- **User-edited config directory & subdir paths** (`uncRoot`, `stagingDir`, `nasBackupDir`, `tagstudioCopyPath`, `ingestionTargetSubdir`): call `.trim()` on the outer config input before passing it to `normalizePath(...)`, then check the required root kind (`startsWith('//')` for UNC roots; relative non-drive for `ingestionTargetSubdir`).
