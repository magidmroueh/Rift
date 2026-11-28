# Rift implementation

Build one vertical slice at a time in milestone order. In each slice, document the user journey, boundary contracts, failure cases, fixtures, and acceptance checks. Record a design decision before changing persisted data, security behavior, or a public API.

Use the pinned Bun version and frozen lockfile. Keep workspaces runnable without external credentials. Use synthetic fixtures first. Validate unknown inputs at boundaries, and avoid mutation of source Git state during review. Keep unsupported features visible in the interface.
