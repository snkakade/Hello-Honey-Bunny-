/** @OnlyCurrentDoc */
const HHB_WORKBOOK_API = "https://hellohoneybunny.com/api/maintenance/workbook";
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
