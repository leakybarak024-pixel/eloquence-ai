import pg from "pg";

export type Queryable = {
  query<R = Record<string, any>>(sql: string, params?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
};

export function createDb(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on("error", (error: Error) => console.error(JSON.stringify({ level: "error", msg: "db_pool", error: error.message })));

  /** Runs fn in a transaction with transaction-local tenant context, so pooled connections never keep it. */
  async function tx<T>(ctx: { userId?: string; workspaceId?: string }, fn: (q: Queryable) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.user_id', $1, true), set_config('app.workspace_id', $2, true)", [
        ctx.userId ?? "",
        ctx.workspaceId ?? "",
      ]);
      const result = await fn(client as unknown as Queryable);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch((e: Error) => (broken = e));
      throw error;
    } finally {
      client.release(broken);
    }
  }

  return { query: pool.query.bind(pool) as Queryable["query"], tx, close: () => pool.end() };
}
export type Db = ReturnType<typeof createDb>;
