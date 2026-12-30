import { completeOrderReceipt, pollOrderReceipts } from "./order-receipts";
import type { DispatchEnv } from "./dispatch";
import { orderAlertRecipient } from "./dispatch-notifications";
import { applyDispatchAction, dispatchActionKey } from "./dispatch";
import { nowSeconds, statement, type CommerceDb } from "./store";
import { allocateManualOrder, dispatchProjection, projections } from "./sync";

type Pending = { id: string; entity_type: keyof typeof projections; entity_id: string; attempts: number };
type Alert = { id: string; order_id: string; kind: string; owner: string | null; attempts: number };
type Cell = string | number | null;

export type BridgeEnv = DispatchEnv & {
  WORKBOOK_BRIDGE_TOKEN_HASH?: string;
};

export async function workbookBridge(db: CommerceDb, env: BridgeEnv, body: Record<string, unknown>) {
  const now = nowSeconds();
  if (body.action === "receipts") return pollOrderReceipts(db,env,body.since);
  if (body.action === "sheetAction") {
    const { row, tab } = body;
    if (typeof row !== "number" || !Number.isInteger(row) || row<2 || row>2000 ||
      !Array.isArray(body.cells) || body.cells.length>11 || !body.cells.every(cell=>typeof cell==="string" && cell.length<=200)) {
      return { error:"Check the staff action row." };
    }
    const cells = body.cells.map(cell=>cell.trim());
    if (tab === "Manual Intake") return { result:await allocateManualOrder(db,cells) };
    if (tab !== "Dispatch Actions" || cells.length!==4 || !cells[0] || !cells[1] || !cells[2]) return {error:"Check the dispatch action."};
    const [reference,action,actor,note] = cells;
    return { result:await applyDispatchAction(db,reference,action,actor,note,await dispatchActionKey(row,cells)) };
  }
  if (body.action === "complete") {
    const { id, attempt, type, delivered } = body;
    if (typeof id !== "string" || id.length>180 || !Number.isSafeInteger(attempt) || typeof attempt!=="number") return {error:"Check the job reference."};
    if (type === "receipt") return completeOrderReceipt(db,id,attempt,body.outcome);
    if (type === "sheet") {
      await statement(db,"UPDATE sync_jobs SET status='COMPLETE' WHERE id=? AND attempts=? AND status='RUNNING'",id,attempt).run();
    } else if (type === "email" && delivered === true) {
      await statement(db,"UPDATE operations_alerts SET sent_at=? WHERE id=? AND attempts=? AND sent_at IS NULL",now,id,attempt).run();
    } else return {error:"Unsupported job outcome."};
    return { ok:true };
  }
  if (body.action !== "poll") return {error:"Unsupported workflow action."};
  const next = await statement(db,`SELECT id,entity_type,entity_id,attempts FROM sync_jobs
    WHERE status IN ('PENDING','RUNNING') AND entity_type!='bottle_credit' AND next_attempt_at<=? ORDER BY next_attempt_at LIMIT 20`,now).all<Pending>();
  const rows = [];
  for (const job of next.results) {
    if (job.entity_type === "customer") {
      // The private staff API remains the source of contact details.
      await statement(db,"UPDATE sync_jobs SET status='COMPLETE' WHERE id=? AND attempts=?",job.id,job.attempts).run();
      continue;
    }
    const projection=projections[job.entity_type];
    if (!projection) continue;
    const claimed=await statement(db,`UPDATE sync_jobs SET status='RUNNING',attempts=attempts+1,next_attempt_at=?
      WHERE id=? AND attempts=? AND status IN ('PENDING','RUNNING') AND next_attempt_at<=?`,now+540,job.id,job.attempts,now).run();
    if (!claimed.meta.changes) continue;
    const sql=job.entity_type==="order" ? dispatchProjection : projection.sql;
    const row=await statement(db,sql,job.entity_id).first<Record<string,Cell>>();
    if (!row) continue;
    await statement(db,"INSERT OR IGNORE INTO sheets_rows(entity_type,entity_id) VALUES (?,?)",job.entity_type,job.entity_id).run();
    const target=await statement(db,"SELECT row_number FROM sheets_rows WHERE entity_type=? AND entity_id=?",job.entity_type,job.entity_id)
      .first<{row_number:number}>();
    if (!target) continue;
    const values=Object.entries(row).map(([key,value])=>value===null ? "" : typeof value==="number" && key.endsWith("_paise") ? value/100 : value);
    rows.push({ id:job.id, attempt:job.attempts+1, tab:projection.tab, row:target.row_number+1, values });
  }
  const alerts=[];
  if (body.emailReady===true) {
    const {results}=await statement(db,`SELECT a.id,a.order_id,a.kind,a.attempts,w.owner FROM operations_alerts a
      LEFT JOIN fulfilment_work w ON w.order_id=a.order_id WHERE a.sent_at IS NULL AND a.next_attempt_at<=?
      ORDER BY a.next_attempt_at LIMIT 10`,now).all<Alert>();
    for (const job of results) {
      const claimed=await statement(db,`UPDATE operations_alerts SET attempts=attempts+1,next_attempt_at=?
        WHERE id=? AND attempts=? AND sent_at IS NULL AND next_attempt_at<=?`,now+540,job.id,job.attempts,now).run();
      if (!claimed.meta.changes) continue;
      if (job.kind==="overdue" && job.owner) {
        await statement(db,"UPDATE operations_alerts SET sent_at=? WHERE id=? AND attempts=?",now,job.id,job.attempts+1).run();
        continue;
      }
      alerts.push({id:job.id,attempt:job.attempts+1,reference:job.order_id,
        kind:job.kind,to:orderAlertRecipient});
    }
  }
  return { rows,alerts };
}
