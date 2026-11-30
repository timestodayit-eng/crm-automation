/**
 * মিসড কল অটো-SMS — Google Sheet ব্যাকআপ স্ক্রিপ্ট
 *
 * যেভাবে বসাবেন:
 * 1. নতুন একটা Google Sheet খুলুন → Extensions → Apps Script
 * 2. সেখানে যা আছে মুছে এই পুরো কোডটা পেস্ট করুন
 * 3. নিচের SECRET-এ নিজের একটা গোপন কোড লিখুন (প্যানেলেও এটাই দেবেন) → Save
 * 4. Deploy → New deployment → Type: Web app
 *      Execute as: Me   ·   Who has access: Anyone
 *    → Deploy → অনুমতি দিন → যে Web app URL দেখাবে সেটা কপি করুন
 * 5. প্যানেলের সেটিংস → Google Sheet ব্যাকআপ-এ URL আর গোপন কোড বসান
 */
const SECRET = 'এখানে-নিজের-গোপন-কোড-লিখুন';

function doPost(e) {
  const out = (o) => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return out({ ok: false, error: 'bad request' });
  }
  // আগে-পরের ফাঁকা জায়গা ধরা হয় না। না মিললে শুধু দৈর্ঘ্য জানানো হয় (কোড নয়), যাতে ভুলটা ধরা যায়।
  const mine = String(SECRET).trim();
  const theirs = String((req && req.secret) || '').trim();
  if (theirs !== mine) return out({ ok: false, error: 'wrong secret', expectedLength: mine.length, gotLength: theirs.length, placeholder: mine === 'এখানে-নিজের-গোপন-কোড-লিখুন' });
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (req.ping) return out({ ok: true, spreadsheet: ss.getName() });

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const headers = req.headers || [];
    const rows = req.rows || [];
    let sh = ss.getSheetByName(req.sheet);
    if (!sh) sh = ss.insertSheet(req.sheet);
    if (sh.getLastRow() === 0 && headers.length) {
      sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
      sh.setFrozenRows(1);
    } else if (headers.length > sh.getLastColumn()) {
      // নতুন কলাম যোগ হলে পুরনো Sheet-এর শিরোনামেও বসিয়ে দেয়
      const from = sh.getLastColumn() + 1;
      sh.getRange(1, from, 1, headers.length - from + 1).setValues([headers.slice(from - 1)]).setFontWeight('bold');
    }
    if (!rows.length) return out({ ok: true, appended: 0, updated: 0 });

    const width = rows[0].length;
    const key = typeof req.key === 'number' ? req.key : 0; // কোন কলাম দিয়ে সারি চেনা হবে (ID)
    const last = sh.getLastRow();
    const ids = last > 1 ? sh.getRange(2, key + 1, last - 1, 1).getDisplayValues().map((r) => String(r[0])) : [];
    const where = {};
    ids.forEach((id, i) => (where[id] = i + 2));

    let updated = 0;
    const fresh = [];
    rows.forEach((r) => {
      const at = where[String(r[key])];
      if (at) {
        // নাম্বারের শুরুর ০ যাতে না হারায় — সব ঘর লেখা (text) হিসেবে
        sh.getRange(at, 1, 1, width).setNumberFormat('@').setValues([r]);
        updated++;
      } else {
        fresh.push(r);
      }
    });
    if (fresh.length) {
      sh.getRange(sh.getLastRow() + 1, 1, fresh.length, width).setNumberFormat('@').setValues(fresh);
    }
    return out({ ok: true, appended: fresh.length, updated: updated });
  } finally {
    lock.releaseLock();
  }
}

function doGet() {
  return ContentService.createTextOutput('Missed call backup script is running.');
}
