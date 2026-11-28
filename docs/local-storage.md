# Immutable artifact storage

Call `openStorage(directory)` with a private per-user directory. Store redacted bytes with `putArtifact(bytes, mediaType)` and retain the returned SHA-256 digest. Open the same directory after restart and call `readArtifact(digest)`. The result distinguishes an unknown digest, missing bytes and failed integrity verification.

SQLite owns artifact metadata. Each writer flushes and verifies a private staging file, publishes it with a hard link, flushes the containing directory, then inserts the metadata. A retry verifies an existing blob before adopting it. An interruption after publication leaves recoverable bytes. A partial staging file is never used as evidence.

Migrations reserve the writer slot before checking the schema version. An existing database gets a verified standalone snapshot before its schema changes. To restore, stop all Rift processes, move the database and its WAL and shared-memory files aside, and copy the backup to `rift.sqlite` with mode 0600 alongside the objects directory. The backup contains metadata. Keep the objects directory when restoring artifact contents.

The storage tests exercise reopen, interrupted metadata insertion, concurrent migration, tampered and missing objects, and restoration from a pre-migration database copy.
