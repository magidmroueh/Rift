# Register a Git checkout

Run `rift init` from a checkout, or `rift init <directory> --json` from another directory. The CLI resolves the argument against its working directory. Registration reads Git metadata and stores the result in Rift's private database. A bare repository returns a null worktree.

## Identity and transaction

Schema version 2 assigns a UUID to each Git common-directory identity and a separate UUID to each worktree Git-directory identity within that repository. Re-registering refreshes the canonical paths and last-seen timestamps. Two linked worktrees share their repository UUID. One immediate SQLite transaction commits both rows after Git discovery succeeds. Version 1 databases use the existing backup and migration path.

## Daemon contract

`POST /api/v1/repos` accepts a JSON object containing an absolute `directory` string. The caller supplies the CLI bearer credential or an authenticated browser session with the daemon's Origin. Success returns the repository and worktree records. Invalid input returns 400 and an unavailable Git checkout returns 422. Both failures leave registrations intact.

The acceptance fixture registers two linked worktrees, retries concurrently, restarts the daemon, and checks the returned UUIDs and database row counts.
