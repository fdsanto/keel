import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

export type KeelDb = NodePgDatabase<typeof schema>;

declare global {
  var __keelPgPool: Pool | undefined;
}

function getPool(): Pool {
  if (!globalThis.__keelPgPool) {
    const connectionString =
      process.env.DATABASE_URL ?? "postgresql://keel:keel@localhost:5432/keel";
    globalThis.__keelPgPool = new Pool({ connectionString });
  }
  return globalThis.__keelPgPool;
}

export const db: KeelDb = drizzle(getPool(), { schema });

export async function closeDb(): Promise<void> {
  if (globalThis.__keelPgPool) {
    await globalThis.__keelPgPool.end();
    globalThis.__keelPgPool = undefined;
  }
}
