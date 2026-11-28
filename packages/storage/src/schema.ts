import { integer, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";

export const repositories = sqliteTable("repositories", {
  id: text().primaryKey(),
  identity: text().notNull().unique(),
  commonDir: text().notNull(),
  objectFormat: text({ enum: ["sha1", "sha256"] }).notNull(),
  createdAt: integer().notNull(),
  lastSeenAt: integer().notNull(),
});
export const worktrees = sqliteTable("worktrees", {
  id: text().primaryKey(),
  repositoryId: text()
    .notNull()
    .references(() => repositories.id),
  identity: text().notNull(),
  root: text().notNull(),
  lastSeenAt: integer().notNull(),
}, (table) => [unique().on(table.repositoryId, table.identity)]);
export const artifacts = sqliteTable("artifacts", {
  digest: text().primaryKey(),
  mediaType: text().notNull(),
  storageVersion: integer().notNull(),
  byteLength: integer().notNull(),
  createdAt: integer().notNull(),
});
