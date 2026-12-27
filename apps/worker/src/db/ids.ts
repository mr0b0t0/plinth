import { type Column, type SQL, sql } from "drizzle-orm";

/**
 * `column IN (ids)` with the ids as one JSON parameter. D1 binds at most 100 parameters per
 * statement, so inArray fails for a list that can grow past that, such as an account's artifacts.
 */
export function inIds(column: Column, ids: readonly string[]): SQL {
  return sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
}
