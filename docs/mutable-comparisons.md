# MAG-157 · Staged and working comparisons

## Design decision

Both targets compare against the selected worktree's HEAD, or an empty tree before its first commit. The staged target reads blobs from the index. The working target reads the current raw bytes at tracked paths. A file with different staged and working bytes therefore produces two independently reopenable targets. Untracked files require explicit selection and Git ignore rules apply. Sparse entries use their staged value. Each observation can scan up to 256 MiB of regular working files. Larger scans report the capture limit. Changed files above 250 KiB retain their object identity and an omission reason.

Store mutable results as version 2 comparison artifacts in the existing target table. Each result records its worktree ID, capture mode, untracked selection, pinned base, file modes, byte-path identities, object IDs, omission reasons and numbered patch hunks. Existing version 1 committed artifacts keep their original interpretation. Temporary raw contents stay outside the product database.

Enumerate the index and HEAD with read-only Git commands. Open working files relative to the checkout directory descriptor with no-follow traversal. Read symlink targets as bytes. Run patch generation against private temporary copies. Compare repeated observations before publishing and retry once on a detected concurrent edit. Continued changes fail the request.

## User journey and boundaries

Run `rift review --staged` and `rift review --worktree` in the same checkout. Add `--include-untracked` to the working target to include nonignored untracked files. Use `--directory` to select a linked checkout and `rift show <id>` to reopen its evidence after editing it or restarting the daemon. Neither command commits, stashes or writes to the index.

The authenticated target endpoint accepts a registered worktree ID and a spec with repository ID and kind `index` or `worktree`. Only the working kind accepts the untracked flag. The daemon validates the repository/worktree pairing and the filesystem identity before and after reading. A bare checkout cannot supply a mutable target. Unmerged index stages and unstable captures produce explicit errors. Omitted binary, sensitive, oversized, inaccessible and gitlink content remains visible in the comparison. Credential redaction applies per hunk; see [redaction](redaction.md).

## Fixtures and acceptance

Partially stage a file in a linked checkout and capture both sides. Verify the retained text, compare refs, index and working bytes around capture, then edit the source and reopen both IDs. Exercise opt-in untracked and ignored files, unborn HEAD, deletions, binary and sensitive inputs, symlinks, unusual filenames and a concurrent edit at the observation boundary. Run the frozen Bun installation, build, tests and browser check on macOS and Linux.
