import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "sqlite",
  dbCredentials: {
    // Default Hub db path; override via HUB_DB_PATH env var at runtime
    url: process.env["HUB_DB_PATH"] ?? "./hub.db",
  },
});
