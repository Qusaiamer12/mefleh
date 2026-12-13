#!/usr/bin/env node
/* فحص القارئ على كل التاريخ: بيمرّر كل سطر راجعه قصي بالنسخة الاحتياطية على القارئ القديم (origin/main)
   والجديد (الملف الحالي)، وبيطلع كم سطر صار أحسن وكم صار أسوأ.
   أي «أسوأ» = قاعدة بتخربط إشي كان صح → صلّحها أو احذفها قبل الـcommit.
   الاستعمال: node tools/reader-history-check.js snap.json [ref=origin/main]  (قراءة بس، ما بيكتب على النظام) */
const fs = require('fs'), path = require('path'), { execSync } = require('child_process');
const [snap, ref = 'origin/main'] = process.argv.slice(2);
if (!snap) { console.error('usage: node tools/reader-history-check.js snap.json [ref]'); process.exit(1); }
const backup = JSON.parse(fs.readFileSync(snap, 'utf8'));
const inv = ((backup.data && backup.data.wh_invoices_v1) || backup.invoices || []).filter(v => v.review !== true);
const oldFile = path.join(__dirname, '.reader-old.js');
fs.writeFileSync(oldFile, execSync(`git show ${ref}:tools/wa-reader.js`, { cwd: path.join(__dirname, '..') }));
function run(file) {
  const R = require(file), app = R.loadApp(backup), out = new Map(), k = s => String(app.call('key', String(s || '')));
  for (const v of inv) for (const r of v.rows || []) {
    const o = String(r.original || '');
    if (!o || o.includes(' + ') || o.startsWith('[AI]') || !r.item) continue;
    let x = null;
    try { x = app.call('parseLine', R.prepLine(o).line, { day: '', voucher: v.voucher, date: v.date, cancelLast: false }); } catch (e) {}
    out.set(v.id + '|' + r.id, { o, ok: !!x && k(x.item) === k(r.item) && (+x.weight || 0) === (+r.weight || 0) && (+x.qty || 0) === (+r.qty || 0),
      got: x ? `${x.item} ${x.weight || ''} ×${x.qty}` : '-', want: `${r.item} ${r.weight || ''} ×${r.qty}` });
  }
  return out;
}
let A, B;
try { A = run(oldFile); B = run(path.join(__dirname, 'wa-reader.js')); } finally { fs.unlinkSync(oldFile); }
let a = 0, b = 0, n = 0; const worse = [], better = [];
for (const [id, x] of A) {
  const y = B.get(id); n++; a += x.ok; b += y.ok;
  if (x.ok && !y.ok) worse.push(`  «${x.o}»  كان: ${x.want}  صار: ${y.got}`);
  if (!x.ok && y.ok) better.push(`  «${x.o}»  → ${y.want}`);
}
console.log(`أسطر: ${n} · القديم ${(100 * a / n).toFixed(1)}% · الجديد ${(100 * b / n).toFixed(1)}% · أحسن ${better.length} · أسوأ ${worse.length}`);
if (worse.length) { console.log('❌ أسوأ:\n' + worse.join('\n')); process.exit(2); }
console.log('✅ ولا سطر خرب');
