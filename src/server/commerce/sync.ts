import { googleToken } from "./sheets";
import { nowSeconds, statement, type CommerceDb } from "./store";

export type OperationsEnv = {
  SHEETS_SYNC_ENABLED?: string;
  GOOGLE_SHEETS_OPERATIONS_ID?: string;
  GOOGLE_OPERATIONS_CLIENT_EMAIL?: string;
  GOOGLE_OPERATIONS_PRIVATE_KEY?: string;
};

type Cell = string | number | null;
type Job = { id: string; entity_type: string; entity_id: string; attempts: number };
const projections = {
  customer: { tab: "Web Customers", sql: "SELECT id,verified_contact FROM customers WHERE id=?" },
  order: { tab: "Web Orders", sql: "SELECT id,customer_id,provider_order_id,total_paise,payment_status,fulfilment_status FROM orders WHERE id=?" },
  order_items: { tab: "Order Items", sql: "SELECT order_id,product_id,quantity,unit_paise FROM order_items WHERE order_id||':'||product_id=?" },
  subscription: { tab: "Web Subscriptions", sql: "SELECT id,customer_id,plan_id,provider_subscription_id,agreed_paise,mandate_status FROM subscriptions WHERE id=?" },
  payment: { tab: "Web Payments", sql: "SELECT id,order_id,subscription_id,amount_paise,captured_at FROM payments WHERE id=?" },
  cycle: { tab: "Web Subscription Cycles", sql: "SELECT id,subscription_id,provider_payment_id,start_date,end_date FROM subscription_cycles WHERE id=?" },
  delivery_run: { tab: "Web Delivery Runs", sql: "SELECT id,route_id,service_date,capacity,reserved FROM delivery_runs WHERE id=?" }
} as const;

export async function syncOperations(db: CommerceDb, env: OperationsEnv) {
  if (env.SHEETS_SYNC_ENABLED !== "true" || !env.GOOGLE_SHEETS_OPERATIONS_ID ||
      !env.GOOGLE_OPERATIONS_CLIENT_EMAIL || !env.GOOGLE_OPERATIONS_PRIVATE_KEY) throw new Error("Operations sync unavailable");

  const access = await googleToken(env.GOOGLE_OPERATIONS_CLIENT_EMAIL, env.GOOGLE_OPERATIONS_PRIVATE_KEY, true);
  const { results: jobs } = await statement(db, `SELECT id,entity_type,entity_id,attempts FROM sync_jobs
    WHERE status IN ('PENDING','RUNNING') AND next_attempt_at<=?
    ORDER BY next_attempt_at LIMIT 10`, nowSeconds()).all<Job>();

  let completed = 0;
  let failed = 0;
  for (const job of jobs) {
    const now = nowSeconds();
    const claim = await statement(db, `UPDATE sync_jobs SET status='RUNNING',attempts=attempts+1,next_attempt_at=?
      WHERE id=? AND attempts=? AND status IN ('PENDING','RUNNING') AND next_attempt_at<=?`,
    now + 60, job.id, job.attempts, now).run();
    if (claim.meta.changes !== 1) continue;

    try {
      const projection = projections[job.entity_type as keyof typeof projections];
      if (!projection) throw new Error("Unsupported sync job");
      const data = await statement(db, projection.sql, job.entity_id).first<Record<string, Cell>>();
      if (!data) throw new Error("Missing sync data");
      await statement(db, "INSERT OR IGNORE INTO sheets_rows (entity_type,entity_id) VALUES (?,?)", job.entity_type, job.entity_id).run();
      const row = await statement(db, "SELECT row_number FROM sheets_rows WHERE entity_type=? AND entity_id=?",
        job.entity_type, job.entity_id).first<{ row_number: number }>();
      if (!row) throw new Error("Missing sync row");
      const target = row.row_number + 1;
      const range = encodeURIComponent(`'${projection.tab}'!A${target}`);
      const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(env.GOOGLE_SHEETS_OPERATIONS_ID)}/values/${range}?valueInputOption=RAW`, {
        method: "PUT", body: JSON.stringify({ values: [Object.entries(data).map(([key, value]) =>
          value === null ? "" : typeof value === "number" && key.endsWith("_paise") ? value / 100 : value)] }),
        headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" }, signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) throw new Error("Operations write unavailable");
      await statement(db, "UPDATE sync_jobs SET status='COMPLETE' WHERE id=? AND attempts=? AND status='RUNNING'", job.id, job.attempts + 1).run();
      completed++;
    } catch {
      const delay = Math.min(3600, 30 * 2 ** Math.min(job.attempts, 7));
      await statement(db, "UPDATE sync_jobs SET status='PENDING',next_attempt_at=? WHERE id=? AND attempts=? AND status='RUNNING'",
        nowSeconds() + delay, job.id, job.attempts + 1).run();
      failed++;
    }
  }
  return { completed, failed };
}
