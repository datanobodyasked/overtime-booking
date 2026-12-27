// Mail sender: paste into script.google.com, set KEY, deploy as a web app (Execute as: Me, Access: Anyone).
var KEY = 'CHANGE-ME';
function doPost(e) {
  var m = JSON.parse(e.postData.contents);
  if (KEY === 'CHANGE-ME' || m.key !== KEY) return reply_(false);
  MailApp.sendEmail(m.to, m.subject, m.text, { name: 'Overtime booking' });
  return reply_(true);
}
function reply_(ok) { return ContentService.createTextOutput(JSON.stringify({ ok: ok })); }
/** Run once to grant the permission to send email. */
function authorise() { MailApp.getRemainingDailyQuota(); }
