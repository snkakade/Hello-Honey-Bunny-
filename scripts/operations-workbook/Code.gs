/** @OnlyCurrentDoc */
const HHB_WORKBOOK_API = "https://hellohoneybunny.com/api/maintenance/workbook";
const HHB_RECEIPT_SENDER = "hellohoneybunnyfarms@gmail.com";
const HHB_ORDER_TOOL = "https://hellohoneybunny.com/staff-dispatch";
// Small, embedded version of public/assets/brand/payment-logo.png.
const HHB_LOGO_PNG =
  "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" +
  "RK5CYII=";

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
    const api = helloHoneyBunnyWorkbookApi_(props);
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
    const receiptSettings = PropertiesService.getUserProperties();
    if (!receiptSettings.getProperty("HHB_RECEIPTS_FAST")) runHelloHoneyBunnyReceipts_();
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

function helloHoneyBunnyWorkbookApi_(props) {
    const token=props.getProperty("WORKBOOK_BRIDGE_TOKEN");
    if (!token) throw new Error("The workbook connection has no token.");
    return data => {
      const response=UrlFetchApp.fetch(HHB_WORKBOOK_API,{
        method:"post",contentType:"application/json",headers:{Authorization:"Bearer "+token},
        payload:JSON.stringify(data),muteHttpExceptions:true
      });
      if (response.getResponseCode()!==200) throw new Error("Website operations returned HTTP "+response.getResponseCode());
      return JSON.parse(response.getContentText());
    };
}

function helloHoneyBunnyLogo_() {
  return Utilities.newBlob(Utilities.base64Decode(HHB_LOGO_PNG),"image/png","hello-honey-bunny.png");
}

function enableHelloHoneyBunnyReceipts() {
  if (Session.getEffectiveUser().getEmail() !== HHB_RECEIPT_SENDER) {
    throw new Error("Run this setup from the Hello Honey Bunny Farms Gmail account.");
  }
  const settings = PropertiesService.getUserProperties();
  if (!settings.getProperty("HHB_RECEIPTS_SINCE")) {
    settings.setProperty("HHB_RECEIPTS_SINCE",String(Math.floor(Date.now()/1000)));
  }
  if (!ScriptApp.getProjectTriggers().some(trigger=>trigger.getHandlerFunction()==="syncHelloHoneyBunnyReceipts")) {
    ScriptApp.newTrigger("syncHelloHoneyBunnyReceipts").timeBased().everyMinutes(1).create();
  }
  settings.setProperty("HHB_RECEIPTS_FAST","1");
  syncHelloHoneyBunnyReceipts();
}

function syncHelloHoneyBunnyReceipts() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try { runHelloHoneyBunnyReceipts_(); }
  finally { lock.releaseLock(); }
}

function runHelloHoneyBunnyReceipts_() {
  const since = PropertiesService.getUserProperties().getProperty("HHB_RECEIPTS_SINCE");
  if (!since || Session.getEffectiveUser().getEmail() !== HHB_RECEIPT_SENDER) return;
  const props = PropertiesService.getScriptProperties();
  sendHelloHoneyBunnyReceipts_(helloHoneyBunnyWorkbookApi_(props),props,Number(since));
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
        attachments:[receipt], inlineImages:{ brandLogo:helloHoneyBunnyLogo_() }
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
  const heading = pdf ? "Payment receipt" : "Your payment is confirmed";
  const logo = pdf ? "data:image/png;base64,"+HHB_LOGO_PNG : "cid:brandLogo";
  const sans = "'Avenir Next',Avenir,'Segoe UI',Arial,sans-serif";
  const serif = "'Iowan Old Style',Baskerville,Georgia,'Times New Roman',serif";
  const link = (url,label) => `<p style="margin:12px 0 0"><a style="color:#183d2b;font-weight:600" href="${escape(url)}">${label}</a></p>`;
  const row = (label,value) => `<tr><th scope="row" style="text-align:left;font-weight:normal;padding:9px 6px 9px 0;border-bottom:1px solid #eadfc8">${escape(label)}</th><td style="text-align:right;padding:9px 0;border-bottom:1px solid #eadfc8;overflow-wrap:anywhere;word-wrap:break-word">${escape(value)}</td></tr>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;background:#f3ead7;color:#172219;font:15px/1.55 ${sans}">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:20px 10px">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:570px;background:#fffaf0;border:1px solid #d8c8aa;border-radius:16px">
  <tr><td style="padding:16px 22px;border-bottom:1px solid #eadfc8">
  <table role="presentation" cellspacing="0" cellpadding="0"><tr>
  <td style="padding-right:11px"><img src="${logo}" alt="" width="50" height="50" style="display:block;border:0"></td>
  <td style="font:22px/1.1 ${serif};color:#8f4617">hello honey bunny
  <div style="margin-top:4px;font:600 10px/1.3 ${sans};letter-spacing:2px;text-transform:uppercase;color:#496044">Farms</div></td>
  </tr></table></td></tr>
  <tr><td style="padding:22px;background:#183d2b;color:#fffaf0;border-top:3px solid #f2a93b">
  <h1 style="margin:0;font:32px/1.05 ${serif};color:#fffaf0">${heading}</h1>
  <p style="margin:10px 0 0">${pdf ? "Billed to "+escape(job.customerName) : "Hi "+escape(job.firstName || job.customerName)+", thank you for ordering from our farm. Your PDF receipt is attached."}</p>
  </td></tr>
  <tr><td style="padding:22px">
  <h2 style="margin:0 0 5px;font:25px/1.1 ${serif};color:#183d2b">Order summary</h2>
  <table width="100%" cellspacing="0" cellpadding="0">${summary.map(([label,value])=>row(label,value)).join("")}
  <tr><th scope="row" style="padding:12px;text-align:left;background:#f3ead7;color:#183d2b">Total paid</th><td style="padding:12px;text-align:right;font-weight:bold;background:#f3ead7;color:#183d2b;white-space:nowrap">${money(job.totalPaise)}</td></tr></table>
  <div style="margin:17px 0;padding:13px 15px;border-left:3px solid #f2a93b;background:#f3ead7">
  <h2 style="margin:0 0 3px;font:22px/1.1 ${serif};color:#183d2b">${method}</h2><p style="margin:0">${instructions}</p>
  ${!pdf && job.pickupMap ? link(job.pickupMap,"Open collection location") : ""}
  ${!pdf && job.statusUrl ? link(job.statusUrl,"Check order status") : ""}
  </div>
  <h2 style="margin:0 0 4px;font:22px/1.1 ${serif};color:#183d2b">Payment details</h2>
  <table width="100%" cellspacing="0" cellpadding="0" style="font-size:12px;table-layout:fixed">${facts.map(([label,value])=>row(label,value)).join("")}</table>
  <p style="margin:15px 0 0;font-size:12px;color:#5a655b">Need help with your order? <a style="color:#183d2b;overflow-wrap:anywhere" href="mailto:${HHB_RECEIPT_SENDER}">Email the farm team</a>.</p>
  </td></tr></table></td></tr></table></body></html>`;
  const text = [
    heading, "Hi "+(job.firstName||job.customerName)+", your receipt is attached.",
    ...facts.map(([label,value])=>label+": "+value), "",
    ...summary.map(([label,value])=>label+"  "+value), "Total paid  "+money(job.totalPaise), "",
    method, instructions, job.pickupMap, job.statusUrl, "", brand
  ].filter(value=>value!==undefined).join("\n");
  return { html,text };
}
