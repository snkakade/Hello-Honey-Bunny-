type Value = string | number | null;
export interface Statement {
  bind(...values: Value[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}
export interface CommerceDb {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<unknown>;
}

export const nowSeconds = () => Math.floor(Date.now() / 1000);
export const statement = (db: CommerceDb, sql: string, ...values: Value[]) => db.prepare(sql).bind(...values);

export type Order = { id: string; provider_order_id: string | null; customer_id: string; total_paise: number; payment_status: string; fulfilment_status: string };
export type Quote = { id: string; customer_id: string; pin: string; items: string; subtotal_paise: number; delivery_paise: number; total_paise: number; expires_at: number; approved_at: number | null };

export function audit(db: CommerceDb, actor: string, action: string, id: string) {
  return statement(db, "INSERT INTO audit_log VALUES (?,?,?,?,?)", crypto.randomUUID(), actor, action, id, nowSeconds());
}

export function syncJob(db: CommerceDb, entity: string, id: string) {
  return statement(db, `INSERT INTO sync_jobs (id,entity_type,entity_id,next_attempt_at) VALUES (?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET status='PENDING',next_attempt_at=excluded.next_attempt_at`, `${entity}:${id}`, entity, id, nowSeconds());
}


export function syncDispatchException(db: CommerceDb, reference: string) {
  return statement(db, `INSERT INTO sync_jobs (id,entity_type,entity_id,next_attempt_at)
    SELECT 'exception:'||reference,'exception',reference,? FROM fulfilment_exceptions WHERE reference=?
    ON CONFLICT(id) DO UPDATE SET status='PENDING',next_attempt_at=excluded.next_attempt_at`, nowSeconds(), reference);
}
