import { applyDispatchAction, dispatchActionKey } from "./dispatch";
import { googleToken } from "./sheets";
import { nowSeconds, statement, type CommerceDb } from "./store";

export type OperationsEnv = {
  SHEETS_SYNC_ENABLED?: string;
  FULFILMENT_OPERATIONS_ENABLED?: string;
  GOOGLE_SHEETS_OPERATIONS_ID?: string;
  GOOGLE_OPERATIONS_CLIENT_EMAIL?: string;
  GOOGLE_OPERATIONS_PRIVATE_KEY?: string;
};

const firstDataRow = 2;

type Cell = string | number | null;
type Job = { id: string; entity_type: string; entity_id: string; attempts: number };
export const projections = {
  customer: { tab: "Web Customers", sql: "SELECT id,verified_contact FROM customers WHERE id=?" },
  order: { tab: "Web Orders", sql: "SELECT id,customer_id,provider_order_id,total_paise,payment_status,fulfilment_status FROM orders WHERE id=?" },
  order_items: { tab: "Order Items", sql: "SELECT order_id,product_id,quantity,unit_paise FROM order_items WHERE order_id||':'||product_id=?" },
  subscription: { tab: "Web Subscriptions", sql: "SELECT id,customer_id,plan_id,provider_subscription_id,agreed_paise,mandate_status FROM subscriptions WHERE id=?" },
  payment: { tab: "Web Payments", sql: "SELECT id,order_id,subscription_id,amount_paise,captured_at FROM payments WHERE id=?" },
  cycle: { tab: "Web Subscription Cycles", sql: "SELECT id,subscription_id,provider_payment_id,start_date,end_date FROM subscription_cycles WHERE id=?" },
  refund: { tab: "Web Refunds", sql: "SELECT id,payment_id,amount_paise,status FROM refunds WHERE id=?" },
  exception: { tab: "Web Fulfilment Exceptions", sql: "SELECT reference,kind,datetime(created_at,'unixepoch','+330 minutes'),state FROM fulfilment_exceptions WHERE reference=?" },
  bottle_credit: { tab: "Web Bottle Credits", sql: "SELECT order_id,bottles,amount_paise,datetime(recorded_at,'unixepoch','+330 minutes') FROM bottle_credits WHERE order_id=?" },
  drop: { tab: "Web Subscription Drops", sql: "SELECT d.cycle_id,c.subscription_id,d.service_date,r.route_id,d.status FROM scheduled_deliveries d JOIN subscription_cycles c ON c.id=d.cycle_id LEFT JOIN delivery_runs r ON r.id=d.run_id WHERE d.cycle_id||':'||d.service_date=?" },
  delivery_run: { tab: "Web Delivery Runs", sql: "SELECT id,route_id,service_date,capacity,reserved FROM delivery_runs WHERE id=?" }
} as const;

export const dispatchProjection = `SELECT o.id, COALESCE(q.id,o.id) AS reference, o.provider_order_id,
  o.total_paise,o.payment_status,o.fulfilment_status,q.method,q.service_date,
  CASE WHEN q.handover_at IS NOT NULL THEN strftime('%H:%M',q.handover_at+19800,'unixepoch') END AS handover_local,
  q.product_id,(SELECT strftime('%Y-%m-%d %H:%M',MIN(captured_at)+19800,'unixepoch') FROM payments WHERE order_id=o.id) AS paid_local,
  w.owner,CASE WHEN o.fulfilment_status IN ('REQUESTED','FAILED_DELIVERY') OR w.stage='STOPPED'
  OR EXISTS (SELECT 1 FROM customer_order_messages m WHERE m.order_id=o.id AND m.state='REVIEW')
  THEN 'Needs action'
  WHEN o.fulfilment_status='AWAITING_PAYMENT' THEN 'Awaiting payment'
  WHEN o.fulfilment_status IN ('CONFIRMED','OUT_FOR_DELIVERY') THEN
    CASE WHEN q.service_date IS NULL OR q.service_date<date('now','+330 minutes') THEN 'Needs action'
    WHEN q.service_date=date('now','+330 minutes') THEN 'Today'
    WHEN q.service_date=date('now','+330 minutes','+1 day') THEN 'Tomorrow' ELSE 'Scheduled' END
  ELSE 'Closed' END AS queue,
  strftime('%Y-%m-%d %H:%M',w.updated_at+19800,'unixepoch') AS updated_local,
  json_extract(q.snapshot,'$.checkoutContact.name') AS customer_name,
  json_extract(q.snapshot,'$.checkoutContact.email') AS customer_email,
  CASE WHEN json_extract(q.snapshot,'$.checkoutContact.name') IS NOT NULL THEN q.phone END AS customer_phone,
  strftime('%Y-%m-%d %H:%M',json_extract(q.snapshot,'$.checkoutContact.submittedAt'),'unixepoch','+330 minutes') AS order_placed_local,
  CASE WHEN o.provider_order_id IS NOT NULL THEN (SELECT p.id FROM payments p WHERE p.order_id=o.id ORDER BY p.captured_at,p.id LIMIT 1) END AS provider_payment_id,
  (SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id=o.id) AS quantity,
  json_extract(q.snapshot,'$.campaign.utm_source') AS utm_source,
  json_extract(q.snapshot,'$.campaign.utm_medium') AS utm_medium,
  json_extract(q.snapshot,'$.campaign.utm_campaign') AS utm_campaign,
  json_extract(q.snapshot,'$.campaign.utm_id') AS utm_id,
  json_extract(q.snapshot,'$.campaign.utm_content') AS utm_content,
  json_extract(q.snapshot,'$.campaign.utm_term') AS utm_term,
  json_extract(q.snapshot,'$.campaign.placement') AS placement,
  json_extract(q.snapshot,'$.campaign.gclid') AS gclid,
  json_extract(q.snapshot,'$.campaign.gbraid') AS gbraid,
  json_extract(q.snapshot,'$.campaign.wbraid') AS wbraid,
  json_extract(q.snapshot,'$.campaign.fbclid') AS fbclid,
  json_extract(q.snapshot,'$.checkoutContact.firstName') AS customer_first_name,
  json_extract(q.snapshot,'$.checkoutContact.lastName') AS customer_last_name,
  CASE WHEN json_extract(q.snapshot,'$.offline.paymentMode') IS NOT NULL THEN 'Offline' ELSE 'Website' END AS order_source,
  json_extract(q.snapshot,'$.offline.paymentMode') AS offline_payment_mode,
  NULLIF(json_extract(q.snapshot,'$.offline.paymentReference'),'') AS offline_payment_reference,
  json_extract(q.snapshot,'$.offline.discountPaise') AS offline_discount_paise,
  json_extract(q.snapshot,'$.offline.receivedBy') AS offline_received_by
  FROM orders o LEFT JOIN checkout_requests q ON q.quote_id=o.quote_id
  LEFT JOIN fulfilment_work w ON w.order_id=o.id WHERE o.id=?`;

async function readDispatchActions(db: CommerceDb, endpoint: string, access: string) {
  const headers = { Authorization: `Bearer ${access}`, "Content-Type": "application/json" };
  const range = `'Dispatch Actions'!A${firstDataRow}:E2000`;
  const response = await fetch(`${endpoint}/values/${encodeURIComponent(range)}`, { headers,signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("Dispatch action read unavailable");
  const { values = [] } = await response.json() as { values?: (string | number)[][] };
  const updates = [];
  for (const [index,row] of values.entries()) {
    if (updates.length === 10) break;
    if (!row[0] || !row[1] || !row[2] || row[4]) continue;
    const [reference,action,actor,note = ""] = row.slice(0,4).map(cell=>String(cell).trim());
    const key = await dispatchActionKey(index+firstDataRow,[reference,action,actor,note]);
    const result = await applyDispatchAction(db,reference,action,actor,note,key);
    updates.push({ range: `'Dispatch Actions'!E${index+firstDataRow}`, values: [[result]] });
  }
  if (!updates.length) return 0;
  const written = await fetch(`${endpoint}/values:batchUpdate`, {
    method:"POST", headers,signal:AbortSignal.timeout(5000),
    body:JSON.stringify({valueInputOption:"RAW",data:updates})
  });
  if (!written.ok) throw new Error("Dispatch action result write unavailable");
  return updates.length;
}

export async function allocateManualOrder(db: CommerceDb, row: string[]) {
  const [reference,,channel,product,rawQuantity,,,owner] = row.map(cell=>String(cell).trim());
  const quantity=Number(rawQuantity);
  if (!/^[A-Za-z0-9-]{6,50}$/.test(reference ?? "") || !["WhatsApp","IndiaMART","Email","Phone"].includes(channel) ||
    !["MILK-500","MILK-1L"].includes(product) || !Number.isSafeInteger(quantity) || quantity<1 || quantity>24 ||
    !owner || owner.length<2 || owner.length>40) return "Enter a unique reference, channel, MILK-500 or MILK-1L, quantity and staff owner.";
  try {
    await statement(db,`INSERT OR IGNORE INTO manual_milk_allocations(reference,channel,product_id,quantity,owner)
      VALUES (?,?,?,?,?)`,reference,channel,product,quantity,owner).run();
    const existing=await statement(db,"SELECT product_id,quantity FROM manual_milk_allocations WHERE reference=?",reference)
      .first<{product_id:string;quantity:number}>();
    return existing?.product_id===product && existing.quantity===quantity ? "Stock allocated" : "This reference already has a different allocation.";
  } catch (error) {
    return error instanceof Error && error.message.includes("checkout stock unavailable") ? "Insufficient stock" : "Allocation unavailable. Check the database before retrying.";
  }
}

async function allocateManualOrders(db: CommerceDb, endpoint: string, access: string) {
  const headers = { Authorization: `Bearer ${access}`, "Content-Type": "application/json" };
  const response = await fetch(`${endpoint}/values/${encodeURIComponent(`'Manual Intake'!A${firstDataRow}:L2000`)}`, {
    headers,signal:AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error("Manual intake unavailable");
  const { values = [] } = await response.json() as { values?: (string | number)[][] };
  const updates = [];
  for (const [index,row] of values.entries()) {
    if (updates.length === 10) break;
    if (row[8] !== "ALLOCATE" || row[11]) continue;
    const result = await allocateManualOrder(db,row.slice(0,11).map(String));
    updates.push({range:`'Manual Intake'!L${index+firstDataRow}`,values:[[result]]});
  }
  if (!updates.length) return 0;
  const written=await fetch(`${endpoint}/values:batchUpdate`,{
    method:"POST",headers,signal:AbortSignal.timeout(5000),body:JSON.stringify({valueInputOption:"RAW",data:updates})
  });
  if (!written.ok) throw new Error("Manual allocation result write unavailable");
  return updates.length;
}

export async function syncOperations(db: CommerceDb, env: OperationsEnv) {
  if (env.SHEETS_SYNC_ENABLED !== "true" || !env.GOOGLE_SHEETS_OPERATIONS_ID ||
      !env.GOOGLE_OPERATIONS_CLIENT_EMAIL || !env.GOOGLE_OPERATIONS_PRIVATE_KEY) throw new Error("Operations sync unavailable");

  const access = await googleToken(env.GOOGLE_OPERATIONS_CLIENT_EMAIL, env.GOOGLE_OPERATIONS_PRIVATE_KEY, true);
  const endpoint = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(env.GOOGLE_SHEETS_OPERATIONS_ID)}`;
  const [actions,allocations] = env.FULFILMENT_OPERATIONS_ENABLED === "true" ? await Promise.all([
    readDispatchActions(db,endpoint,access).catch(() => "unavailable"),
    allocateManualOrders(db,endpoint,access).catch(() => "unavailable")
  ]) : [0,0];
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
      const sql = job.entity_type === "order" && env.FULFILMENT_OPERATIONS_ENABLED === "true" ? dispatchProjection : projection.sql;
      const data = await statement(db, sql, job.entity_id).first<Record<string, Cell>>();
      if (!data) throw new Error("Missing sync data");
      await statement(db, "INSERT OR IGNORE INTO sheets_rows (entity_type,entity_id) VALUES (?,?)", job.entity_type, job.entity_id).run();
      const row = await statement(db, "SELECT row_number FROM sheets_rows WHERE entity_type=? AND entity_id=?",
        job.entity_type, job.entity_id).first<{ row_number: number }>();
      if (!row) throw new Error("Missing sync row");
      const target = row.row_number + 1;
      const range = encodeURIComponent(`'${projection.tab}'!A${target}`);
      const response = await fetch(`${endpoint}/values/${range}?valueInputOption=RAW`, {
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
  return { completed, failed, actions, allocations };
}
