import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const artifacts = sqliteTable("artifacts", {
  digest: text().primaryKey(),
  mediaType: text().notNull(),
  storageVersion: integer().notNull(),
  byteLength: integer().notNull(),
  createdAt: integer().notNull(),
});
