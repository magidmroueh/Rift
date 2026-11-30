# Local daemon lifecycle

The daemon holds an exclusive transaction in a dedicated rollback-journal SQLite database for its lifetime. SQLite releases the OS lock on process exit, including a crash. A new owner can replace stale discovery only after acquiring the lock. The lock database is separate from future product storage.

Discovery is atomically published after the listener and private CLI credential are ready. CLI reuse requires an authenticated health response matching the discovered process and instance UUID. The CLI credential and discovery are owner-only local files. Future provider credentials use separate credential storage.

The daemon issues a one-minute browser bootstrap token after CLI authentication. The browser removes the fragment from its history and exchanges the token once for a one-hour, host-only, HttpOnly session. Sessions expire on daemon restart. Bootstrap exchange requires the daemon origin, and all routes validate the Host header.

Run `bun run rift daemon start --json` and `bun run rift open` from the checkout. Use `rift status --json` to inspect the instance and `rift daemon stop` to release the lock. The public health check reports the protocol version. To identify the daemon, the CLI sends a fresh challenge and checks a keyed proof over the protocol, instance UUID, PID and challenge before using its private credential.

The process fixtures start concurrent clients in a temporary private directory, stop and restart the daemon, and exercise stale discovery. The browser fixture opens the fragment link, checks that it disappears from history and reloads the authenticated session.

When multiple CLI calls race to start the daemon, each caller owns the child it launched until it verifies which process won. A caller that accepts another instance terminates and reaps its own pending child first. This prevents a delayed contender from taking the lifetime lock after the accepted instance shuts down.
