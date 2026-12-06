/** @OnlyCurrentDoc */
const HHB_WORKBOOK_API = "https://hellohoneybunny.com/api/maintenance/workbook";
const HHB_RECEIPT_SENDER = "hellohoneybunnyfarms@gmail.com";
const HHB_ORDER_TOOL = "https://hellohoneybunny.com/staff-dispatch";

function setupHelloHoneyBunnyOperations() {
  const workbook = SpreadsheetApp.getActiveSpreadsheet();
  if (!workbook || !workbook.getSheetByName("Dispatch Actions")) throw new Error("Open the private Hello Honey Bunny logistics workbook.");
  const config = PropertiesService.getScriptProperties();
  if (!config.getProperty("WORKBOOK_BRIDGE_TOKEN")) throw new Error("Add WORKBOOK_BRIDGE_TOKEN in Script Properties first.");
  syncHelloHoneyBunnyOperations();
  if (!ScriptApp.getProjectTriggers().some(trigger=>trigger.getHandlerFunction()==="syncHelloHoneyBunnyOperations")) {
    ScriptApp.newTrigger("syncHelloHoneyBunnyOperations").timeBased().everyMinutes(5).create();
  }
}

function syncHelloHoneyBunnyOperations() {
  const lock=LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const book=SpreadsheetApp.getActiveSpreadsheet();
    if (!book || !book.getSheetByName("Dispatch Actions")) throw new Error("The private logistics workbook is unavailable.");
    const props=PropertiesService.getScriptProperties();
    const token=props.getProperty("WORKBOOK_BRIDGE_TOKEN");
    if (!token) throw new Error("The workbook connection has no token.");
    const api = data => {
      const response=UrlFetchApp.fetch(HHB_WORKBOOK_API,{
        method:"post",contentType:"application/json",headers:{Authorization:"Bearer "+token},
        payload:JSON.stringify(data),muteHttpExceptions:true
      });
      if (response.getResponseCode()!==200) throw new Error("Website operations returned HTTP "+response.getResponseCode());
      return JSON.parse(response.getContentText());
    };
    const jobs=api({action:"poll",emailReady:MailApp.getRemainingDailyQuota()>10});
    for (const job of jobs.rows) {
      const sheet=book.getSheetByName(job.tab);
      if (!sheet) throw new Error("Missing operations tab "+job.tab);
      if (job.row>sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(),job.row-sheet.getMaxRows());
      const values=job.values.map(value=>typeof value==="string" && /^[=+@-]/.test(value) ? "'"+value : value);
      sheet.getRange(job.row,1,1,values.length).setValues([values]);
    }
    SpreadsheetApp.flush();
    for (const job of jobs.rows) api({action:"complete",type:"sheet",id:job.id,attempt:job.attempt});
    for (const job of jobs.alerts) {
      const marker="mail:"+job.id;
      const previous=props.getProperty(marker);
      if (!previous) {
        // Keep the marker if Google returns an ambiguous failure so staff can verify Sent before resending.
        props.setProperty(marker,"sending");
        MailApp.sendEmail(job.to,"Hello Honey Bunny · "+(job.kind==="overdue" ? "Unclaimed paid order" : job.kind==="paid" ? "Paid web order" : "Refund update"),
          "Order "+job.reference+"\nOpen the private staff queue: "+HHB_ORDER_TOOL+"#"+job.reference);
        props.setProperty(marker,"sent");
      } else if (previous!=="sent") {
        console.warn("Verify the staff email before resending an uncertain alert.");
        continue;
      }
      api({action:"complete",type:"email",id:job.id,attempt:job.attempt,delivered:true});
      props.deleteProperty(marker);
    }
    const receiptStart = PropertiesService.getUserProperties().getProperty("HHB_RECEIPTS_SINCE");
    if (receiptStart && Session.getEffectiveUser().getEmail() === HHB_RECEIPT_SENDER) {
      sendHelloHoneyBunnyReceipts_(api,props,Number(receiptStart));
    }
    for (const [name,width,status,done] of [["Dispatch Actions",4,null,5],["Manual Intake",11,"ALLOCATE",12]]) {
      const sheet=book.getSheetByName(name);
      const count=Math.min(sheet.getLastRow(),2000)-1;
      if (count<1) continue;
      const values=sheet.getRange(2,1,count,done).getDisplayValues();
      let applied=0;
      for (const [index,cells] of values.entries()) {
        if (applied>=8) break;
        if (!cells[0] || cells[done-1] || (status ? cells[8]!==status : !cells[1] || !cells[2])) continue;
        const result=api({action:"sheetAction",tab:name,row:index+2,cells:cells.slice(0,width)});
        if (result.result) sheet.getRange(index+2,done).setValue(result.result);
        applied++;
      }
    }
  } finally {
    lock.releaseLock();
  }
}

function enableHelloHoneyBunnyReceipts() {
  if (Session.getEffectiveUser().getEmail() !== HHB_RECEIPT_SENDER) {
    throw new Error("Run this setup from the Hello Honey Bunny Farms Gmail account.");
  }
  const settings = PropertiesService.getUserProperties();
  if (!settings.getProperty("HHB_RECEIPTS_SINCE")) {
    settings.setProperty("HHB_RECEIPTS_SINCE",String(Math.floor(Date.now()/1000)));
  }
  setupHelloHoneyBunnyOperations();
}

function sendHelloHoneyBunnyReceipts_(api, props, since) {
  if (MailApp.getRemainingDailyQuota()<5) return;
  for (const job of api({action:"receipts",since}).receipts) {
    const marker = "mail:"+job.id;
    const finish = outcome => api({action:"complete",type:"receipt",id:job.id,attempt:job.attempt,outcome});
    const previous = props.getProperty(marker);
    if (previous === "sent") {
      finish("sent");
      props.deleteProperty(marker);
      continue;
    }
    if (previous) {
      finish("review");
      continue;
    }
    let receipt;
    let content;
    try {
      content = helloHoneyBunnyReceipt_(job);
      receipt = HtmlService.createHtmlOutput(helloHoneyBunnyReceipt_(job,true).html).getAs(MimeType.PDF)
        .setName("Hello-Honey-Bunny-Receipt-"+job.reference+".pdf");
    } catch {
      finish("retry");
      continue;
    }
    props.setProperty(marker,"sending");
    try {
      MailApp.sendEmail({
        to:job.recipient, subject:"Payment received for your Hello Honey Bunny order",
        name:"Hello Honey Bunny Farms", replyTo:HHB_RECEIPT_SENDER, body:content.text, htmlBody:content.html,
        attachments:[receipt]
      });
      props.setProperty(marker,"sent");
    } catch {
      finish("review");
      continue;
    }
    finish("sent");
    props.deleteProperty(marker);
  }
}

function helloHoneyBunnyReceipt_(job, pdf) {
  const brand = "Hello Honey Bunny Farms";
  const money = paise => new Intl.NumberFormat("en-IN",{style:"currency",currency:"INR"}).format(paise/100);
  const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
  }[char]));
  const delivery = job.method==="delivery";
  const method = delivery ? "Home delivery" : job.method==="courier" ? "Your own Porter" : "Pickup";
  const instructions = job.review ? "We’re reviewing your order and will contact you with the next steps."
    : delivery ? "We’ll get in touch to confirm your delivery timing and details."
    : job.method==="courier" ? "Your collection point is in Baner, Pune. Please wait for our ready message before booking your Porter."
    : "Your pickup point is in Baner, Pune. Please wait for our ready message before coming by.";
  const date = Utilities.formatDate(new Date(job.paidAt*1000),"Asia/Kolkata","d MMM yyyy, h:mm a");
  const facts = [
    ["Order reference",job.reference], ["Razorpay order ID",job.providerOrderId],
    ["Payment transaction ID",job.paymentId], ["Paid on",date]
  ];
  const summary = [
    ...job.items.map(item=>[item.quantity+" × "+item.label,money(item.quantity*item.unitPaise)]),
    ...(delivery ? [["Delivery fee",money(job.deliveryPaise)]] : [])
  ];
  const heading = pdf ? "Payment receipt" : "Payment received";
  const link = (url,label) => `<p style="margin:9px 0 0"><a style="color:#184231" href="${escape(url)}">${label}</a></p>`;
  const row = (label,value) => `<tr><th scope="row" style="text-align:left;font-weight:normal;padding:9px 8px 9px 0;border-bottom:1px solid #eee5d4">${escape(label)}</th><td style="text-align:right;padding:9px 0;border-bottom:1px solid #eee5d4">${escape(value)}</td></tr>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;background:#faf5e9;color:#16291f;font:16px/1.5 Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:20px 12px">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fffdf7;border:1px solid #eee5d4">
  <tr><td style="padding:20px 24px;background:#193d2e;color:#fff8e9;font:22px Georgia,serif">${brand}</td></tr>
  <tr><td style="padding:23px 24px">
  <h1 style="margin:0;color:#193d2e;font:32px Georgia,serif">${heading}</h1>
  <p style="margin:9px 0 16px">${pdf ? "Billed to "+escape(job.customerName) : "Hi "+escape(job.firstName || job.customerName)+", your payment went through. Your receipt is attached."}</p>
  <table width="100%" cellspacing="0" cellpadding="0" style="font-size:13px;table-layout:fixed;overflow-wrap:anywhere">${facts.map(([label,value])=>row(label,value)).join("")}</table>
  <h2 style="margin:23px 0 4px;font:22px Georgia,serif">Order summary</h2>
  <table width="100%" cellspacing="0" cellpadding="0">${summary.map(([label,value])=>row(label,value)).join("")}
  <tr><th scope="row" style="padding-top:11px;text-align:left">Total paid</th><td style="padding-top:11px;text-align:right;font-weight:bold;color:#193d2e">${money(job.totalPaise)}</td></tr></table>
  <div style="margin:20px 0 0;padding:14px 16px;background:#f3ead7">
  <h2 style="margin:0 0 3px;font:21px Georgia,serif">${method}</h2><p style="margin:0">${instructions}</p>
  ${!pdf && job.pickupMap ? link(job.pickupMap,"Open collection location") : ""}
  ${!pdf && job.statusUrl ? link(job.statusUrl,"Check order status") : ""}
  </div><p style="margin:19px 0 0;font-size:13px">Need help? Reply to ${HHB_RECEIPT_SENDER}.</p>
  </td></tr></table></td></tr></table></body></html>`;
  const text = [
    heading, "Hi "+(job.firstName||job.customerName)+", your receipt is attached.",
    ...facts.map(([label,value])=>label+": "+value), "",
    ...summary.map(([label,value])=>label+"  "+value), "Total paid  "+money(job.totalPaise), "",
    method, instructions, job.pickupMap, job.statusUrl, "", brand
  ].filter(value=>value!==undefined).join("\n");
  return { html,text };
}
