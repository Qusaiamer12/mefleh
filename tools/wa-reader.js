#!/usr/bin/env node
/* ==========================================================
   قارئ تصدير شات واتساب — يحوّل جروب الزبون لملف سندات جاهز
   ----------------------------------------------------------
   بيشغّل نفس قارئ النظام (parseLine/findItem/priceOf من
   public/index.html) داخل Node — ما في نسخة ثانية من القواعد.
   لا يكتب على النظام ولا على فايربيس: بيطلّع ملفات فقط.

   الاستخدام:
     node tools/wa-reader.js parse <chat.txt|chat.zip> --customer اسلام
          [--from 2026-09-08] [--to 2026-09-25] [--backup backup.json]
          [--mdy|--dmy] [--out imports/out] [--photos photos.txt] [--no-memory]
       --backup بيشغّل كمان «ذاكرة المراجعات»: التصحيحات اللي عملتها على
       استيرادات قبل بتنطبق لحالها (📚 بالملاحظات وبـ review.md)
       → import.json  (لزر «استيراد سندات جاهزة» بالإعدادات)
       → review.md    (البنود المشكوك فيها + الصور اللي لازم تنقرا)
       → media/       (صور الفواتير إذا التصدير «مع الوسائط»)

     node tools/wa-reader.js compare <import.json> <ref.json>
          [--customer اسلام] [--voucher إدخال]
       ref.json = نسخة احتياطية من النظام، أو مصفوفة سندات
       [{date,voucher,rows:[{item,weight,qty,price}]}]
   ========================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

/* ---------- تحميل قارئ النظام داخل vm ---------- */
function loadApp(backup) {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  const store = new Map();
  const el = () => ({ style: {}, textContent: '', classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, appendChild() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
  const sb = {
    console, Intl, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0,
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null),
                    setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { getElementById: () => el(), addEventListener() {}, createElement: el, body: el(),
                querySelector: () => null, querySelectorAll: () => [] },
    navigator: { onLine: true }, location: { protocol: 'file:' },
  };
  sb.window = sb; sb.addEventListener = () => {};
  vm.createContext(sb);
  /* البلوك 0 = الأدوات والبيانات، البلوك 1 = محرك القراءة */
  vm.runInContext(blocks[0], sb, { filename: 'index.html#0' });
  vm.runInContext(blocks[1], sb, { filename: 'index.html#1' });
  const run = s => vm.runInContext(s, sb);
  if (backup) {
    sb.__b = backup;
    /* قائمة الأصناف والأسعار الحية + التصحيحات المتعلَّمة — قراءة فقط */
    run('if(Array.isArray(__b.items)&&__b.items.length) items=__b.items;'
      + 'if(__b.settings&&__b.settings.learn) settings.learn=__b.settings.learn;'
      + 'if(__b.settings&&Array.isArray(__b.settings.customers)) settings.customers=__b.settings.customers;');
  }
    const fns = {};
  const call = (fn, ...a) => (fns[fn] = fns[fn] || run(fn))(...a);
  return { sb, run, call };
}

/* ---------- قراءة الملف ---------- */
const AR_DIG = { '٠': 0, '١': 1, '٢': 2, '٣': 3, '٤': 4, '٥': 5, '٦': 6, '٧': 7, '٨': 8, '٩': 9,
                 '۰': 0, '۱': 1, '۲': 2, '۳': 3, '۴': 4, '۵': 5, '۶': 6, '۷': 7, '۸': 8, '۹': 9 };
function normChat(t) {
  return t.replace(/^﻿/, '')
    .replace(/[٠-٩۰-۹]/g, d => AR_DIG[d])
    .replace(/٫/g, '.')
    .replace(/[‎‏‪-‮⁦-⁩]/g, '')
    .replace(/[  ]/g, ' ')
    .replace(/\r\n?/g, '\n');
}

function readChat(file, outDir) {
  const media = [];
  let txt;
  if (/\.zip$/i.test(file)) {
    const list = execFileSync('unzip', ['-Z1', file], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const txtName = list.find(n => /(^|\/)_?chat\.txt$/i.test(n)) || list.find(n => /\.txt$/i.test(n));
    if (!txtName) throw new Error('ما لقيت ملف .txt داخل الـ zip');
    txt = execFileSync('unzip', ['-p', file, txtName], { encoding: 'utf8', maxBuffer: 1 << 28 });
    const imgs = list.filter(n => /\.(jpe?g|png|webp|heic)$/i.test(n));
    if (imgs.length && outDir) {
      const md = path.join(outDir, 'media');
      fs.mkdirSync(md, { recursive: true });
      execFileSync('unzip', ['-o', '-j', '-q', file, ...imgs, '-d', md]);
      imgs.forEach(n => media.push(path.basename(n)));
    }
  } else {
    txt = fs.readFileSync(file, 'utf8');
  }
  return { txt: normChat(txt), media };
}

/* ---------- تقسيم الرسائل ---------- */
/* أندرويد: 02/10/2026, 09:15 - الاسم: النص
   آيفون:   [2/10/26, 9:15:03 AM] الاسم: النص                           */
const HDR = /^\[?(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})[,،]?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp]\.?\s?[Mm]\.?|ص|م)?\]?\s*(?:-\s*)?(.*)$/;
function splitMessages(txt, order) {
  const lines = txt.split('\n');
  const raw = [];
  for (const line of lines) {
    const m = line.match(HDR);
    if (m) raw.push({ a: +m[1], b: +m[2], y: +m[3], hh: +m[4], mm: +m[5], ap: m[7] || '', rest: m[8] || '' });
    else if (raw.length) raw[raw.length - 1].rest += '\n' + line;
  }
  /* ترتيب اليوم/الشهر: رقم أكبر من 12 بيحسم */
  let ord = order;
  if (!ord) {
    if (raw.some(r => r.a > 12)) ord = 'dmy';
    else if (raw.some(r => r.b > 12)) ord = 'mdy';
    else ord = 'dmy';
  }
  const p = n => String(n).padStart(2, '0');
  return {
    order: ord,
    msgs: raw.map(r => {
      const d = ord === 'mdy' ? r.b : r.a, mo = ord === 'mdy' ? r.a : r.b;
      const y = r.y < 100 ? 2000 + r.y : r.y;
      let h = r.hh;
      const ap = r.ap.replace(/[.\s]/g, '').toLowerCase();
      if ((ap === 'pm' || ap === 'م') && h < 12) h += 12;
      if ((ap === 'am' || ap === 'ص') && h === 12) h = 0;
      /* المرسل: «الاسم: النص» — رسائل النظام ما إلها مرسل */
      let sender = '', text = r.rest;
      const c = r.rest.indexOf(': ');
      if (c > 0 && c < 60 && !/\n/.test(r.rest.slice(0, c))) { sender = r.rest.slice(0, c).trim(); text = r.rest.slice(c + 2); }
      return { date: `${y}-${p(mo)}-${p(d)}`, time: `${p(h)}:${p(r.mm)}`, sender, text: text.trim() };
    }),
  };
}

/* رسائل/أسطر ما إلها علاقة بالسندات */
const SKIP_MSG = /^(?:This message was deleted|You deleted this message|تم حذف هذه الرسالة|حذفت هذه الرسالة|Messages and calls are end-to-end encrypted|.*\b(?:created group|created the group|added|joined using|left|removed|changed the (?:group|subject|group icon))\b)/i;
const MEDIA_RE = /<(?:image|video|audio|sticker|GIF|document|Media) omitted>|<attached:\s*([^>]+)>|([^\s<>]+\.(?:jpe?g|png|webp|heic|opus|mp4|pdf))(?:\s*\((?:file attached|ملف مرفق)\))?/i;
const stripMedia = t => t.replace(/<attached:[^>]+>/gi, ' ').replace(MEDIA_RE, ' ').trim();
/* رسالة سعر/كمية بلا صنف: «١٣ونص» «٢٣ وربع» */
const PRICE_ONLY = /^[\d.\s]*(?:و\s*نص|و\s*ربع|ونص|وربع)?[\d.\s]*(?:دينار)?$/;

/* ---------- تجهيز سطر قبل parseLine ---------- */
const CONTAINER = /(?:^|\s)(?:سطل|سظل|سطول|كرتون[ةه]?|كراتين|جاط|جاطات|(?<!خيار\s*(?:بيبي\s*)?)(?:قناني|قنين[ةه])|(?<!مشوي\s*)تنك[ةه]?(?!\s*مشوي)|مرتبان(?!\s*صيني))(?=\s|\d|$)/g;
const HAS_CONTAINER = /(?:^|\s)(?:سطل|سظل|سطول|جاط|جاطات)(?=\s|\d|$)/;
const EXTRA = /(?:^|\s)(?:ikram|اكرام|كبير|صغير|عين[ةه]|ذمم|مستعمل|تجاري|عرض|بدل|مع\s+كياس|\+\s*كيس|بدون\s+[فق]اتور[ةه])(?=\s|$)|(?:^|\s)بيد\s+\S+.*$|مسجلهم.*$|من\s+الوحدات.*$/gi;
const UNIT_TOK = 'كيلو|كغم|كغ|كجم|لتر|غرام|غم|غ|ك';
/* تسميات تعلمتها من كشوفاتك المراجعة (نص الشات وتفريغ الصور) */
const SIZED = /(?:^|[^\d.])\d+(?:\.\d+)?\s*(?:ك|كيلو|كغ|غ|لتر)(?![\u0600-\u06FF])/;
function nameRules(s, photo) {
  /* مراجعة 26/12 — كل وحدة تكررت وتاريخها كله بنفس الاتجاه */
  s = s.replace(/كً+/g, 'ك')                                                          /* «17200كًً» */
       .replace(/(\d{3})'(\d+)(?=\s*(?:ك|كيلو))/g, (m, g, k) => String(+k + g / 1000))      /* «500'9ك» = 9.5ك */
       .replace(/(^|\s)مشح(?=\s)/g, '$1مشرح').replace(/مكسي?كس(?=\s|\d|$)/g, 'مكسيكي')
       .replace(/(?:فلفل\s+)?مكسيكي\s+بلدي/g, 'مكسيكي')
       .replace(/خيار\s*شرا[ئي]ح[\u064B-\u0652]*/g, 'خيار مشرح').replace(/خيار\s+وسط/g, 'اول')
       .replace(/هلا\s+بينو/g, 'هلابينو').replace(/خيار\s+حب[ةه]\s+قزاز/g, 'خيار قزاز')
       .replace(/(?<!ابو\s*)(^|\s)زهر(?:ر[ةه])?(?=\s|\d|$)/g, '$1زهرة')
       .replace(/^((?:\d+\s+)?)ناعم(?=\s+\d)/, '$1اسود ناعم')
       .replace(/نمر[ةه]?\s*\(\s*\d+\s*\)/g, ' ')                                          /* «نمر( 8 )2» = الدرجة مش العدد */
       .replace(/(\d+)\s*(?:غلان|غلن)\s+(?=\d)/g, '$1 ')                                    /* «4غلان 3ك» */
       .replace(/سلط[ةه]\s+زيتون(?:\s+و\s*جزر)?(?:\s+(?:عادي[ةه]?|ساد[ةه]|حار[ةه]?))?(?!\s*(?:اخضر|أخضر|مع))/g, 'مشرح بالجزر');
  /* الاسباني المخلي/المفرغ = اثينا مفرغ 9.36ك (8 من 8) */
  if (/اسباني|إسباني/.test(s) && /مخلي|مفرغ/.test(s) && !/محشي|علب/.test(s))
    s = 'اثينا مفرغ ' + s.replace(/(^|\s)(?:اسباني|إسباني|اسود|مخلي|مفرغ|(?:ال)?مفلح)(?=\s|$)/g, '$1').replace(/(^|\s)(?:اسباني|إسباني|اسود|مخلي|مفرغ|(?:ال)?مفلح)(?=\s|$)/g, '$1')
      .replace(/(^|\s)\d+(?:\.\d+)?\s*ك(?=\s|$)/g, '$1') + ' 9.36ك';
  /* «شيري مخلي سطل» = شيري مفرغ 8ك (السطل 8ك حتى لو مكتوب 10) */
  if (/شيري\s+مخلي\s.*سط[لو]/.test(s)) {
    s = s.replace(/شيري\s+مخلي/, 'شيري مفرغ').replace(/\([^)]*\)/g, ' ').replace(/(^|\s)10\s*ك(?=\s|$)/, '$18ك');
    if (!SIZED.test(s)) s += ' 8ك';
  }
  s = s.replace(/محشي\s+شط[ةه]/g, 'محشي جزر')                    /* محشي شطة = محشي جزر */
       .replace(/^محشي(?=\s+\d)/, 'محشي جزر')                     /* «محشي ١ ١٠ك» */
       .replace(/مشرح\s+اسود/g, 'اسود مشرح')
       .replace(/علب[ةه]\s+اثينا\s+حب(?:\s+علب[ةه])?/g, 'حب اثينا 2.5ك')
       .replace(/كل[اى]?م?اتا\s+يوناني|كلمتا\s+يوناني/g, 'يوناني')
       .replace(/جرجير(\s+تنك)?\s+(?:ال)?مفلح/g, 'جرجير$1')                  /* «جرجير المفلح تنك» = جرجير (مش حب مفلح) */
       /* «بيبي زجاج المفلح» / «خيار مفلح قزاز» = خيار قزاز (حبة) */
       .replace(/(?:بيبي|خيار)\s+(?:زجاج|قزاز)(?:\s+(?:ال)?مفلح)?|خيار\s+(?:ال)?مفلح\s+(?:قزاز|زجاج)/g, 'خيار قزاز')
       /* «مرتبين» = 2 (مقدوس اكسترا مش قاعدة: مرة مكدوس ومرة سوبر) */
       .replace(/(^|\s)مرتب(?:ا)?ين(?=\s|$)/g, '$1 2 ')
       /* أخطاء كتابة: كرسدي/كروسدي، فاارغ، بندوره محففه، كياس، درة */
       .replace(/(^|\s)ك(?:ر|رو)سدي(?=\s|$)/g, '$1كروسيدي').replace(/فاا+رغ/g, 'فارغ').replace(/كراا+تين/g, 'كراتين').replace(/محفف[ةه]/g, 'مجففة').replace(/بدون\s+زيت/g, ' ')
       .replace(/(?<!مع)(^|\s)كياس(?=\s|$)/g, '$1اكياس').replace(/(^|\s)در[ةه](?=\s|\d|$)/g, '$1ذرة').replace(/كً/g, 'ك')
       /* «نمرة ٨» = درجة الزيتون (مش العدد)، و«شطة وعسل» = اسم المورد */
       .replace(/(^|\s)نمر[ةه]\s*\d+/g, '$1').replace(/^(?=.*(?:كروسيدي|نصوحي))(.*)$/, (m, a) => a.replace(/شط[ةه]\s*و\s*عسل/g, ' '))
       /* «جزر دوائر» = جزر (مش لفت دوائر) */
       .replace(/جزر\s+دوائر/g, 'جزر')
       /* «جاط فارغ ٢٥ مربع» (عمار) = جاط فارغ 4ك */
       .replace(/جاط\s+فارغ\s+(\d+)\s+مربع/g, 'جاط فارغ $1 4ك')
       /* غلن/جلن هالبينو أو برجر = 2.5ك */
       .replace(/هلابي+نو/g, 'هلابينو')
       .replace(/((?:هلابينو|هالبينو|برجر)[^\d]*?(?:\s\d+)?)\s*(?:غلان|غلن|جلن|جلان)(?=\s|$)/g, '$1 2.5ك')
       /* الاسباني بالكرتونة: مشرح = مفلح مشرح 9.36ك، حب = حب مفلح 10ك (إذا ما في حجم) */
       .replace(/^(?=.*اسباني)(?=.*مشرح)(?=.*(?:كرتون|كراتين))(?!.*(?:علب|حب[ةه]))(?!.*[\d٠-٩]\s*(?:ك|كيلو|كغ)(?![\u0600-\u06FF]))(.*)$/, (m, a) => a.replace(/(?:مشرح\s+اسباني|اسباني\s+مشرح|اسباني|مشرح)(?:\s+(?:شادي|بندق|ايمن))*/g, ' ').replace(/^/, 'مفلح مشرح ') + ' 9.36ك')
       .replace(/^(?=.*اسباني)(?=.*حب(?:\s|$))(?=.*(?:كرتون|كراتين))(?!.*(?:علب|حب[ةه]|حبات))(?!.*[\d٠-٩]\s*(?:ك|كيلو|كغ)(?![\u0600-\u06FF]))(.*)$/, (m, a) => a.replace(/\+?\s*(?:حب\s+اسباني|اسباني\s+حب)(?:\s+(?:ال)?مفلح)?/g, ' ').replace(/^/, 'حب مفلح ') + ' 10ك');
  /* «سلطة فليفلة» بالرسايل = سلطة حلوة (بالفواتير اسمها بيضل زي ما هو) */
  s = s.replace(photo ? /سلط[ةه]\s+حلو[ةه](?:\s+فلفل)?/g : /سلط[ةه]\s+(?:حلو[ةه](?:\s+فلفل)?|فليفل[ةه])/g, 'سلطة حلوة');
  return s;
}
/* قواعد خاصة بكل زبون — من كشوفاته اللي راجعها */
const CUSTOMER_RULES = {
  /* «زيتون مشوي مصري ٨ك» و«مشوي مصري سطل ١٠ ١٠ك» = اثينا مشوي 8ك
     (عمار من أول، وبلال كمان بأسبوع 10/10 — صارت لكل الزباين) */
  '*': [
    [/(\d+)\s*(?:زيتون|زتون)\s*مشوي\s+مصري\s+(?:8|10)\s*ك/g, '$1 اثينا مشوي 8ك'],
    [/(?:(?:زيتون|زتون)\s*)?مشوي\s+مصري(?:\s+سطل)?\s+(\d+)\s+(?:8|10)\s*ك/g, 'اثينا مشوي $1 8ك'],
    [/مشوي\s+ساد[ةه]\s+مصري\s+(\d+)\s+(?:8|10)\s*ك/g, 'اثينا مشوي $1 8ك'],
  ],
};
/* زباين بنسجّلهم إخراج بس (الإدخال بيسجلوه هم) */
const OUT_ONLY = new Set(['بلال']);
let CUR_CUSTOMER = '';
function prepLine(line) {
  let s = line.trim();
  for (const [re, to] of (CUSTOMER_RULES[CUR_CUSTOMER] || []).concat(CUSTOMER_RULES['*'])) s = s.replace(re, to);
  let price = null, priceNote = '', bonus = false;
  s = s.replace(/^\[Forwarded\]\s*/i, '').replace(/^[+＋]\s*/, '');
  /* أخطاء كتابة متكررة: «مشرخ» «مع حزر» «مشرح الفلح» «مكسكي» ، ونقطة بعد كلمة أو رقم */
  s = s.replace(/مشرخ/g, 'مشرح').replace(/(^|\s)(مع\s+|محشي\s+|ب(?:ال)?)حزر(?=\s|\d|$)/g, '$1$2جزر')
       .replace(/(^|\s)ال?فلح(?=\s|$)/g, '$1المفلح').replace(/مكسكي/g, 'مكسيكي')
       .replace(/([؀-ۿ\d])\.(?=\s|$)/g, '$1').replace(/(?:^|\s)(?:بل\s*مي|بالمي|بالمية)(?=\s|$)/g, ' ');
  /* «عبيد» / «(عبيد)» = سعر التريلة (قرار قصي 20/11) — مش جزء من اسم الصنف */
  let obeid = false;
  /* مصدر الاسباني («بندق» «شادي» «ايمن») بيحدد السعر (بندق 17.5): بنحفظه قبل ما ينشال من الاسم */
  const spSrc = /اسباني/.test(s) ? ((s.match(/(?:^|\s|\()(شادي|بندق|ايمن)(?=\s|\)|$)/) || [])[1] || '') : '';
  const spanish = /اسباني/.test(s);
  s = s.replace(/\(\s*عبيد\s*\)|(^|\s)عبيد(?=\s|\d|$)/g, (m, b) => { obeid = true; return (b || '') + ' '; });
  /* «مشرح المفلح كرتون ١ ١٠ك» = كرتونة مفلح مشرح 9.36ك */
  s = s.replace(/(?:^|\s)(?:مشرح\s+المفلح|مفلح\s+مشرح)(.*?)(^|\s|\d)10(?:ك|كيلو)(?=\s|$)/, (m, mid, b) => ` مفلح مشرح${mid}${b}9.36ك`);
  /* «مقدوس تواصي/اكسترا كرتون ٣ كراتين» بتنسجّل بالحبة: كرتونة 1ك = 12 حبة، وكرتونة 4ك = 4 حبات (من 17/11 كلها هيك) */
  if (/تواصي|اكسترا/.test(s) && /كرتون|كراتين/.test(s) && !/حب[ةها]|حبات|كل\s/.test(s)) {
    const sz = s.match(/(?:^|[^\d.])([14])\s*(?:ك|كيلو)(?![\u0600-\u06FF])/);
    if (sz) {
      const n = (s.replace(/(^|[^\d.])[14]\s*(?:ك|كيلو)(?![\u0600-\u06FF])/, '$1 ').match(/\d+/) || [1])[0];
      s = sz[1] === '1' ? `مكدوس ${n * 12} 1ك` : `مكدوس تواصي ${n * 4} 4ك`;
    }
  }
  /* «مقدوس تواصي … ٤ك» = مكدوس سوبر 4ك؛ تواصي بحجم 1ك/2ك/500غ = مكدوس عادي (من كل تسجيلاتك من تموز) */
  if (/تواصي/.test(s) && /(?:^|\s|[^\d.])4\s*(?:ك|كيلو|كغ)(?![؀-ۿ])/.test(s))
    s = s.replace(/(?:مقدوس|مكدوس)(\s+سوبر)?/, 'مكدوس سوبر').replace(/تواصي/, ' ');
  s = nameRules(s).replace(/(\d+)\s*(?:كراتين|كرتونات)(?=\s|$)/g, ' $1 ');   /* «5كراتين» = العدد */
  /* «جاطات ٤١ فارغ» = جاط فارغ 41 */
  s = s.replace(/(?:^|\s)(سطل|سطول|جاط|جاطات)\s+(\d+)\s+فارغ(?=\s|$)/, (m, c, n) => ` ${/^سط/.test(c) ? 'سطل' : 'جاط'} فارغ ${n}`);
  /* «بونص» = بضاعة مجانية — منسجلها مع ملاحظة */
  s = s.replace(/(\d)?\s*بونص/g, (m, d) => { bonus = true; return d ? d + ' ' : ' '; });
  /* «١٠ ك» → «10ك» ، «٧٠٠ غرام» → «700غ» */
  s = s.replace(new RegExp('(\\d+(?:\\.\\d+)?)\\s+(' + UNIT_TOK + ')(?=\\s|$)', 'g'), '$1$2')
       .replace(/(\d+(?:\.\d+)?)\s*غرام/g, '$1غ');
  /* «الف جاط» = 1000 جاط */
  s = s.replace(/(^|\s)(?:الف|ألف)(?=\s)/g, '$11000');
  /* «٥حبات» «٥٠حبة» = عدد ، «٥٠٠٠تالاف» = 5000 */
  s = s.replace(/(\d+)\s*(?:حبات|حبه|حبة)(?=\s|$)/g, '$1').replace(/(\d)\s*(?:ت?الاف|آلاف)(?=\s|$)/g, '$1');
  /* «٢ك ونص» «٢كيلو ونص» = 2.5 */
  s = s.replace(/(\d+(?:\.\d+)?)\s*(ك|كيلو|كغ)\s*و\s*نص(?=\s|$)/g, (m, n, u) => (+n + 0.5) + 'ك');
  /* «كيلو ونص» بلا رقم = 1.5ك */
  s = s.replace(/(^|\s)(?:كيلو|ك)\s*و\s*نص(?=\s|$)/g, '$11.5ك');
  /* زيت بوزن مش تنكة («زيت ١٨ك ونص» «زيت ٣٤كيلو») = زيت 1ك × الكيلوات */
  s = s.replace(/^زيت\s+(\d+(?:\.\d+)?)\s*(?:ك|كيلو)$/, (m, n) => (+n === 18 || +n === 5 || +n === 30) ? m : `زيت ${n} 1ك`);
  /* «9360ك» = 9.360ك ، «17200ك» = 17.2ك (فاصلة الآلاف ضايعة) */
  s = s.replace(/(\d{4,5})(ك|كيلو)(?![؀-ۿ])/g, (m, n) => (+n / 1000) + 'ك');
  /* سعر صريح: «١٩دينار» */
  s = s.replace(/(\d+(?:\.\d+)?)\s*(?:دينار|دنانير|د\.ا)(?:\s*و\s*(ربع|نص|نصف))?(?=\s|$)/, (m, n, f) => {
    price = +n + (f === 'ربع' ? 0.25 : f ? 0.5 : 0); priceNote = m.trim(); return ' '; });
  /* سعر بعد الحجم: «… ١٠ك  ١٦ونص» */
  if (price === null) {
    s = s.replace(new RegExp('(\\d+(?:\\.\\d+)?(?:' + UNIT_TOK + ')\\S*\\s+.*?)(\\d+(?:\\.\\d+)?)\\s*و\\s*نص\\s*$'), (m, pre, n) => {
      price = +n + 0.5; priceNote = n + ' ونص'; return pre; });
  }
  /* «على ١٧» بآخر السطر = سعر */
  if (price === null) {
    s = s.replace(/(?:^|\s)على\s+(\d+(?:\.\d+)?)\s*$/, (m, n) => { price = +n; priceNote = m.trim(); return ' '; });
  }
  s = s.replace(EXTRA, ' ');
  /* «سطل/كرتون» وصف عبوة — إلا إذا هو الصنف نفسه (سطل فارغ / جاط فارغ) */
  let container = false;
  if (!/(?:سطل|جاط|تنك)\s*(?:فارغ|مربع)/.test(s)) {
    container = HAS_CONTAINER.test(s);
    const t = s.replace(CONTAINER, ' ');
    if (/[؀-ۿ]{2,}/.test(t)) s = t;
  }
  s = s.replace(/(\d)\s*[*×]\s*(\d)/g, '$1 $2').replace(/\s+/g, ' ').trim();
  return { line: s, price, priceNote, bonus, container, obeid, spSrc, spanish };
}

const hasSize = s => new RegExp('\\d(?:' + UNIT_TOK + ')(?![\\u0600-\\u06FF])|(?:^|\\s)ك\\d').test(s);
const warned = r => !r || !r.item || /⚠️|غير واضح/.test(r.notes || '');
/* الصنف نفسه مش معروف (مش بس سعره ناقص) */
const unknown = r => !r || !r.item || /صنف غير موجود|ما في «|حدّد الحجم|غير واضح/.test(r.notes || '');

/* لو الصنف ما انلقى: نجرب أجزاء الاسم (بيشيل أسماء الأطراف مثل «من ام محمد»).
   ما منجرب إلا إذا السطر فيه حجم صريح — حتى ما نخترع بنود من الدردشة. */
/* الطرف (المورد/الزبون الفرعي) من سطر العنوان («ادخال من ابو ساكوت»، «الحمامي اخراج»).
   الإدخال بيتسعّر بآخر سعر من نفس المورد (قرار قصي 20/11) — والإخراج سعره واحد لكل الأطراف. */
const PARTY_ALIAS = {
  'حسن': 'حسن غنام', 'قصي عليان': 'القريه', 'القريه': 'القريه',
  'ابو ثكوت': 'ابو ساكوت', 'ابو سااكوت': 'ابو ساكوت', 'شيخ عمار': 'الشيخ عمار', 'شيخ نادر': 'الشيخ نادر',
  'الحلاوني': 'الحلواني', 'معاويه': 'معاويه', 'يسوف جوهر': 'يوسف جوهر', 'يسوف عليان': 'يوسف عليان',
  'ابو ينا': 'ابو ينال', 'الصحصحاح': 'الصحصاح', 'شادي الدباس': 'شادي دباس', 'ابو طارق الغلايني': 'ابو طارق',
};
const DIR_WORDS = /^(ادخال|اذخال|دخول|استلمنا|اخراج|اخراح|اخرج|اجراج|مرتجع|مرتحع|ارجاع|مرجع|من|لا|لأ|ل|ذمم|شخصي|مع|بدون|فاتوره|فاتورة)$/;
function partyNorm(s) {
  return String(s || '').replace(/[أإآ]/g, 'ا').replace(/ى(?=\s|$)/g, 'ي').replace(/ة(?=\s|$)/g, 'ه').replace(/\s+/g, ' ').trim();
}
function partyOf(lines) {
  const cand = [lines[0], lines[lines.length - 1]].map(x => String(x || '').trim()).filter(x => x && !/[\d٠-٩]/.test(x));
  for (const c of cand) {
    const name = partyNorm(c).split(/[\s\/]+/).filter(w => w && !DIR_WORDS.test(w)).join(' ').trim();
    if (name.length >= 2) return PARTY_ALIAS[name] || name;
  }
  return '';
}
const RETURN_RE = /(^|\s)(مرتجع|مرتحع|ارجاع|مرجع)(\s|$)/;

function rescue(app, row, ctx, header) {
  if (!unknown(row) || row.weight === '' || row.weight === undefined) return row;
  const words = String(row.item || '').split(/\s+/).filter(Boolean);
  /* صنف فاضي («١٧٠ ١٠ك مستعمل») = الصنف مكتوب بسطر العنوان */
  const pool = words.length ? words : String(header || '').split(/\s+/).filter(Boolean);
  if (!pool.length || (words.length === 1)) return row;
  const nums = [row.qty, row.weight + (row.unit && row.unit !== '' ? row.unit : 'ك')].filter(x => x !== '' && x !== undefined).join(' ');
  for (let len = Math.min(pool.length - (words.length ? 1 : 0), 4); len >= 1; len--) {
    for (let i = pool.length - len; i >= 0; i--) {
      const span = pool.slice(i, i + len).join(' ');
      if (span.length < 3) continue;
      const r2 = app.call('parseLine', `${span} ${nums}`, Object.assign({}, ctx));
      if (!unknown(r2)) {
        r2.notes = (r2.notes ? r2.notes + ' • ' : '') + `فهمته من «${span}»`;
        return r2;
      }
    }
  }
  return row;
}

/* ---------- الشات → سندات (تاريخ الرسالة + الاتجاه) ---------- */
function chatToVouchers(app, msgs, opt) {
  CUR_CUSTOMER = opt.customer || '';
  const groups = new Map();
  const log = { skipped: [], removed: [], merged: [], images: [] };
  const grp = (d, v) => {
    const k = d + '|' + v;
    if (!groups.has(k)) groups.set(k, { date: d, voucher: v, rows: [] });
    return groups.get(k);
  };

  /* دمج رسالة «حجم بس» (مثل «١٠ك») مع اللي قبلها من نفس المرسل */
  const list = [];
  for (const m of msgs) {
    const prev = list[list.length - 1];
    if (prev && prev.sender === m.sender && prev.date === m.date
        && /^\s*\d+(?:\.\d+)?\s*(?:ك|كيلو|لتر)\s*$/.test(m.text)) {
      prev.text = prev.text.replace(/\s*$/, ' ' + m.text.trim());
      log.merged.push(`${m.date} ${m.time} «${m.text.trim()}» انضمت للرسالة اللي قبلها`);
      continue;
    }
    list.push(Object.assign({}, m));
  }

  let lastImg = null;
  /* ord = ترتيب الرسالة بالشات — البنود بتنسجّل بنفس ترتيب الكلام والصور */
  for (const [mi, m] of list.entries()) {
    let lineNo = 0;
    if (opt.from && m.date < opt.from) continue;
    if (opt.to && m.date > opt.to) continue;
    if (!m.sender || SKIP_MSG.test(m.text)) continue;

    let text = m.text.replace(/^\[Forwarded\]\s*/i, '');
    let img = null;
    /* «<This message was edited>» علامة واتساب، مش جزء من البند */
    text = text.replace(/\s*<(?:This message was edited|تم تعديل هذه الرسالة|تم تعديل الرسالة)>/gi, '').trim();
    /* «<attached: …>» أولًا — تعليق المستند فيه اسم ملف ثاني («…FrmQR.pdf • 1 page») */
    const med = text.match(/<attached:\s*([^>]+)>/i) || text.match(MEDIA_RE);
    if (med) {
      img = { ord: mi, date: m.date, time: m.time, sender: m.sender,
        file: (med[1] || med[2] || '').trim(), caption: stripMedia(text), notes: [] };
      log.images.push(img);
      lastImg = img;
      text = stripMedia(text);
      /* تعليق المستند هو اسم الملف («الخربة269 - …pdf • 1 page») — مش بنود */
      if (/\.(?:pdf|docx?|xlsx?)$/i.test(img.file)) { img.caption = ''; img.doc = true; text = ''; }
      if (!text) continue;
    }

    /* «بدون ال جرجير» = تعليمات على صورة الفاتورة (سجّلها بدون هالصنف)
       — ما منمسح شي تلقائيًا، منعلّقها على الصورة للقراءة اليدوية */
    const keep = [];
    for (const ln of text.split('\n')) {
      const t = ln.trim();
      if (/^بدون\s/.test(t) && !/^بدون\s+[فق]اتور/.test(t)) {
        const target = img || (lastImg && lastImg.date === m.date ? lastImg : null);
        if (target) target.notes.push(`${m.time} «${t}»`);
        else log.skipped.push({ date: m.date, time: m.time, text: t, why: 'تعليمات «بدون» بلا صورة قبلها' });
        continue;
      }
      if (/^بدون\s+[فق]اتور/.test(t)) continue;           /* معلومة بس — بتنسجل عادي */
      if (t && PRICE_ONLY.test(t) && /ونص|وربع|دينار/.test(t)) {
        log.skipped.push({ date: m.date, time: m.time, text: t, why: 'سعر/رقم بلا صنف' });
        continue;
      }
      keep.push(ln);
    }
    if (!keep.length) continue;

    const ctx = { day: '', voucher: 'إخراج', date: m.date, cancelLast: false };
    const added = [];
    const header = keep[0].trim();
    /* الاتجاه مكتوب بآخر سطر («… ٧ ٥ك / مرتجع»، «… / ادخال من ابو الامين») وما في اتجاه قبله = كل الرسالة إدخال (11 من 11 بالتاريخ).
       «مرتجع ل/الى فلان» بيضل إخراج. */
    const full = keep.map(x => partyNorm(x)).filter(Boolean), tail = full.length > 1 ? full[full.length - 1] : '';
    const tailIn = /^(ادخال|مرتجع|مرتحع|ارجاع|مرجع)(?=\s|$)(?!\s+(?:ل|الي|الى)(?:\s|[\u0600-\u06FF]))/.test(tail) && !/\d/.test(tail)
      && !/ادخال|اخراج|دخول|استلمنا|مرتجع|مرتحع|ارجاع|مرجع/.test(full.slice(0, -1).join(' '));
    if (tailIn) ctx.voucher = 'إدخال';
    for (const ln of keep) {
      if (!ln.trim()) continue;
      const pre = prepLine(ln);
      if (!pre.line) continue;
      let line = pre.line;
      /* «بيبي سطل ٣» بلا حجم → الحجم الافتراضي للصنف (السطل غالبًا 10ك) */
      if (pre.container && !hasSize(line) && /\d/.test(line)) {
        const base = app.call('applyBusinessRules', line.replace(/[\d.]+/g, ' ').trim()).name;
        const ds = app.call('defaultSizeFor', base);
        if (ds !== null) line += ` ${ds}ك`;
      }
      const before = ctx.cancelLast;
      let r = app.call('parseLine', line, ctx);
      if (!before && ctx.cancelLast) {
        const last = added.pop();
        ctx.cancelLast = false;
        if (last) { const gi = last.g.rows.indexOf(last.row); if (gi >= 0) last.g.rows.splice(gi, 1); }
        log.removed.push(`${m.date} ${m.time} «${ln.trim()}» ألغى البند اللي قبله`);
        continue;
      }
      if (!r) {
        if (/\d/.test(pre.line)) log.skipped.push({ date: m.date, time: m.time, text: ln.trim(), why: 'فيه أرقام وما انقرى' });
        continue;
      }
      r = rescue(app, r, { day: '', voucher: ctx.voucher, date: m.date, cancelLast: false }, header);
      /* وزن بلا عدد («جزر ٢٦كيلو» / «شطة ٣كيلو») = عبوة وحدة بهالوزن */
      if ((r.qty === '' || r.qty === undefined) && r.weight !== '' && r.item) {
        r.notes = (r.notes || '').replace(/\s*•?\s*العدد ناقص/, '');
        const ds = app.call('defaultSizeFor', r.base || r.item);
        /* «جزر ٥٠٠كيلو» لازم ما يطابق «جزر 500غ» */
        const clash = /\d(?:ك|كيلو|كغ)(?![\u0600-\u06FF])/.test(line) && /غ/.test(r.unit || '');
        const packs = ((unknown(r) || clash) && ds) ? app.call('kgToPacks', +r.weight, ds) : null;
        if (packs && packs.exact && packs.packs >= 2) {
          /* «جزر ٢٠٠كيلو» = 20 × 10ك */
          const r2 = app.call('parseLine', `${r.base || r.item} ${packs.packs} ${ds}ك`, { day: '', voucher: ctx.voucher, date: m.date, cancelLast: false });
          if (!unknown(r2)) { r = r2; r.notes = (r.notes ? r.notes + ' • ' : '') + `${packs.packs} × ${ds}ك من الوزن الكلي`; }
        }
        /* لبنة بالكيلو: الكيلوهات هي العدد والوزن 1 (زي ما بتسجلها) */
        if ((r.qty === '' || r.qty === undefined) && /^لبن[ةه]$/.test(String(r.base || r.item).trim()) && +r.weight > 20) {
          r.qty = +r.weight; r.weight = 1; r.unit = 'ك'; r.bulk = false;
          r.notes = (r.notes ? r.notes + ' • ' : '') + `لبنة بالكيلو — ${r.qty} كيلو × سعر الكيلو`;
        }
        if (r.qty === '' || r.qty === undefined) {
          r.qty = 1; r.bulk = true;
          r.notes = (r.notes ? r.notes + ' • ' : '') + `وزن بدون عدد — سجلته 1 × ${r.weight}${r.unit || 'ك'}`;
        }
      }
      r.original = ln.trim();
      r.day = app.call('dayNameOf', m.date);
      r.msgTime = m.time; r.sender = m.sender; r.msgHead = header.slice(0, 60);
      r.party = partyOf(keep); r.ret = RETURN_RE.test(partyNorm(header)) || (tailIn && RETURN_RE.test(tail));
      r.ord = mi * 1000 + (++lineNo);
      r.src = img ? 'caption' : 'text';
      if (img) img.notes.push(`${m.time} «${ln.trim()}» انضاف كبند`);
      /* بيع نقدي («زبون نقدي … 1ك نبالي2دينار»): الدنانير هي اللي دفعها الزبون، والبند بينسجّل بسعرنا (12 من 12 بالتاريخ) */
      if (pre.price !== null && ctx.voucher === 'إخراج' && !/سعر/.test(ln) && /نقدي/.test(keep.join(' ')))
        r.notes = (r.notes ? r.notes + ' • ' : '') + `بيع نقدي: دفع ${pre.priceNote}، والسعر سعرنا`;
      else if (pre.price !== null) { r.price = pre.price; r.priceFromMsg = true;
        r.notes = (r.notes ? r.notes + ' • ' : '') + `السعر من الرسالة (${pre.priceNote})`; }
      if (pre.obeid) r.obeid = true;
      if (pre.spSrc) r.spSrc = pre.spSrc;
      /* مراجعة 05/12: 8 أسطر اسباني انشالوا لأنهم مسجلين بالمصدر أو بجروب ثاني */
      if (pre.spanish && /مفلح/.test(r.item || '')) r.notes = (r.notes ? r.notes + ' • ' : '') + '⚠️ اسباني' + (pre.spSrc ? ` (${pre.spSrc})` : '') + ': تأكد إنه مش مسجّل بالمصدر أو بجروب ثاني';
      if (pre.bonus) { r.bonus = true; r.notes = (r.notes ? r.notes + ' • ' : '') + '⚠️ بونص — تأكد من السعر'; }
      const g = grp(m.date, ctx.voucher);
      g.rows.push(r);
      added.push({ g, row: r });
    }
  }
  const vouchers = [...groups.values()].filter(g => g.rows.length)
    .sort((a, b) => (a.date + a.voucher).localeCompare(b.date + b.voucher));
  return { vouchers, log };
}

/* ---------- قراءة صور الفواتير (يدويًا) → بنود ----------
   ملف نصي: لكل صورة سطر عنوان ثم البنود بصيغة النظام «صنف عدد حجمك»:
     # 00003015-PHOTO-2026-09-08-11-49-43.jpg إخراج
     مشكل 5 10ك
     مكسيكي 3 7ك
   التاريخ = تاريخ رسالة الصورة (أو @2026-09-08 بالعنوان). سطر يبدأ بـ ; = تعليق.
   بآخر البند: «@23.25» سعر مكتوب، «!نص» تنبيه للمراجعة. */
function mergePhotos(app, vouchers, images, text) {
  const byKey = new Map(vouchers.map(v => [v.date + '|' + v.voucher, v]));
  const log = [], outside = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const ln = raw.trim();
    if (!ln || ln.startsWith(';')) continue;
    if (ln.startsWith('#')) {
      const h = ln.slice(1).trim();
      const dm = h.match(/@(\d{4}-\d{2}-\d{2})/);
      const vou = /إدخال|ادخال|مرتجع/.test(h) ? 'إدخال' : 'إخراج';
      const ref = h.split(/\s+/)[0];
      const img = images.find(i => i.file && (i.file === ref || i.file.startsWith(ref)));
      const date = dm ? dm[1] : (img && img.date);
      /* صورة مش بالفترة المطلوبة (--from/--to) — منتخطاها بهدوء */
      if (!date) { outside.push(ref); cur = null; continue; }
      cur = { ref, date, vou, img, n: 0 };
      continue;
    }
    if (!cur) continue;
    /* «… @23.25» = سعر مكتوب (بالرسالة أو الوصل)، «… !ملاحظة» = ملاحظة للمراجعة */
    let body = ln, price = null, note = '';
    body = body.replace(/\s!(.+)$/, (m, t) => { note = t.trim(); return ''; });
    body = body.replace(/\s@(\d+(?:\.\d+)?)\s*$/, (m, n) => { price = +n; return ''; });
    const ctx = { day: '', voucher: cur.vou, date: cur.date, cancelLast: false };
    /* نفس قواعد التسمية تبع النص (محشي شطة → محشي جزر، كلمتا يوناني → يوناني …) */
    const pl = nameRules(body, true);
    const r = app.call('parseLine', pl, ctx);
    if (!r) { log.push(`⚠️ ${cur.ref}: «${ln}» ما انقرى`); continue; }
    if (price !== null) { r.price = price; r.priceFromMsg = true;
      r.notes = (r.notes ? r.notes + ' • ' : '') + 'السعر من الرسالة/الوصل'; }
    if (note) r.notes = (r.notes ? r.notes + ' • ' : '') + '⚠️ ' + note;
    r.original = body; r.src = 'image'; r.day = app.call('dayNameOf', cur.date);
    r.msgTime = cur.img ? cur.img.time : ''; r.msgHead = '📷 ' + cur.ref;
    /* بند الصورة مكانه مكان رسالة الصورة بالشات (تعليقها بييجي قبل بنودها) */
    r.ord = cur.img && cur.img.ord !== undefined ? cur.img.ord * 1000 + 500 + (++cur.n) : Infinity;
    const k = cur.date + '|' + cur.vou;
    if (!byKey.has(k)) { const v = { date: cur.date, voucher: cur.vou, rows: [] }; byKey.set(k, v); vouchers.push(v); }
    /* بنود بنفس الفاتورة بتطلع نفس الصنف والحجم (محشي شطة + محشي جزر) بتنجمع بسطر واحد */
    const same = byKey.get(k).rows.find(x => x.msgHead === r.msgHead && x.item === r.item
      && String(x.weight) === String(r.weight) && String(x.unit || '') === String(r.unit || '') && !x.priceFromMsg && !r.priceFromMsg);
    /* بس إذا الاسم الأصلي اتغيّر بالقواعد (محشي شطة → محشي جزر) — غير هيك بيضلوا سطرين زي ما بتسجلهم */
    if (same && +same.qty > 0 && +r.qty > 0 && pl !== body) {
      same.qty = +same.qty + +r.qty;
      if (r.notes) same.notes = (same.notes ? same.notes + ' • ' : '') + r.notes;
      same.original += ' + ' + r.original;
      continue;
    }
    byKey.get(k).rows.push(r);
  }
  vouchers.sort((a, b) => (a.date + a.voucher).localeCompare(b.date + b.voucher));
  /* ترتيب البنود حسب الشات: كلام، صورة، كلام… (sort ثابت — بلا ord بتضل مكانها) */
  for (const v of vouchers) {
    const idx = new Map(v.rows.map((r, i) => [r, i]));
    v.rows.sort((a, b) => ((a.ord ?? Infinity) - (b.ord ?? Infinity)) || (idx.get(a) - idx.get(b)));
  }
  if (outside.length) log.push(`ℹ️ ${outside.length} صورة بملف الصور مش بالفترة (أو مش بالشات): ${outside.join(' ')}`);
  return log;
}

/* «سطل 10ك» لصنف ما إله إلا 8ك بالقائمة (زهرة، شيري مفرغ، دوالي…) = 8ك — زي ما بتصلحها بالمراجعة */
function bucket8(app, vouchers) {
  const log = [];
  for (const v of vouchers) for (const r of v.rows) {
    if (wkey(r.weight) !== '10' || !/ما في «/.test(r.notes || '')) continue;
    const bk = app.call('itemSize', r.item).base;
    const fam = app.run('items').filter(it => app.call('itemSize', it).base === bk);
    const m8 = fam.find(it => +app.call('itemSize', it).size === 8);
    if (!m8 || fam.some(it => +app.call('itemSize', it).size === 10)) continue;
    Object.assign(r, { item: m8.name, weight: 8, unit: m8.unit || 'ك' });
    r.notes = String(r.notes).split(' • ').filter(x => !/ما في «/.test(x)).concat('سطل 10ك = 8ك (ما في غيره بالقائمة)').join(' • ');
    log.push(`${v.date} ${v.voucher}: «${r.original}» → ${m8.name} 8ك`);
  }
  return log;
}
/* ---------- ذاكرة من مراجعاتك ----------
   كل بند مستورد من واتساب وانت راجعته: منقرأ نصّه الأصلي من جديد ومنقارن مع اللي اعتمدته.
   لو نفس النص (بنفس الحجم) غيّرته لصنف/حجم ثاني أكثر ما خليته — المرة الجاية بيتغيّر لحاله
   وعليه ملاحظة 📚. المراجعات الأحدث وزنها أكبر (كل أسبوع أقدم = نص الوزن).
   قراءة بس من النسخة الاحتياطية — ما بنغيّر شي فيها. */
const wkey = w => (w === '' || w === null || w === undefined || isNaN(+w) ? '' : String(+w));
function memKey(app, line, weight) {
  const name = app.call('key', String(line || '').replace(new RegExp('\\d+(?:\\.\\d+)?(?:' + UNIT_TOK + ')?', 'g'), ' '));
  /* حجم مكتوب بالسطر ولا مفهوم من السياق («كلهم 1.2 كيلو») — ما بنخلطهم */
  return name ? name + '@' + wkey(weight) + (hasSize(line) ? '' : '?') : '';
}
function learnMemory(app, backup, opt) {
  const inv = (backup && (backup.invoices || (backup.data && backup.data.wh_invoices_v1))) || [];
  const mem = new Map(); let n = 0;
  const saved = CUR_CUSTOMER;
  for (const v of inv) {
    /* بس اللي راجعته، وقبل الفترة اللي عم نقرأها */
    const until = opt['learn-before'] || opt.from;
    /* كل سند فيه نص أصلي وانت معتمده (واتساب، أو «اقرأ الرسايل» بالنظام) */
    if (v.review === true || (until && v.date >= until)) continue;
    CUR_CUSTOMER = v.customer;
    for (const r of v.rows || []) {
      const orig = String(r.original || '');
      if (!orig || orig.includes(' + ') || orig.startsWith('[AI]') || !r.item) continue;
      const p = prepLine(orig);
      const r0 = app.call('parseLine', p.line, { day: '', voucher: v.voucher, date: v.date, cancelLast: false });
      if (!r0 || !r0.item) continue;
      const k = memKey(app, p.line, r0.weight);
      if (!k) continue;
      const same = app.call('key', r0.item) === app.call('key', r.item) && wkey(r0.weight) === wkey(r.weight);
      const q0 = r0.qty === '' || r0.qty === null || r0.qty === undefined ? 1 : +r0.qty;
      const kilos = q0 > 0 && +r0.weight > 0 && +r.qty > 0 && +r.weight > 0
        && Math.abs(q0 * r0.weight - r.qty * r.weight) < 1e-6;
      if (!mem.has(k)) mem.set(k, []);
      mem.get(k).push({ cust: v.customer, date: v.date, kilos, ratio: q0 > 0 && +r.qty > 0 ? +r.qty / q0 : 0, item: r.item, weight: r.weight, unit: r.unit || '',
        dec: same ? 'keep' : app.call('key', r.item) + '@' + wkey(r.weight) + (r.unit || '') });
      n++;
    }
  }
  CUR_CUSTOMER = saved;
  return { mem, n };
}
/* قرار الزبون نفسه أولًا؛ إذا ما إله تاريخ مع هالنص — قرار باقي الزباين */
function memDecide(list, customer) {
  const own = list.filter(e => e.cust === customer);
  const ev = own.length ? own : list;
  const last = ev.reduce((m, e) => (e.date > m ? e.date : m), '');
  const sc = new Map();
  for (const e of ev) {
    const w = Math.pow(0.5, (Date.parse(last) - Date.parse(e.date)) / 864e5 / 7);
    const s = sc.get(e.dec) || { w: 0, n: 0, e: [] };
    s.w += w; s.n++; s.e.push(e); sc.set(e.dec, s);
  }
  const best = [...sc.entries()].sort((a, b) => b[1].w - a[1].w)[0];
  const keep = sc.get('keep');
  if (!best || best[0] === 'keep' || (keep && keep.w >= best[1].w)) return null;
  best[1].e.sort((a, b) => a.date.localeCompare(b.date));
  return Object.assign(best[1], { own: own.length > 0, keepN: keep ? keep.n : 0 });
}
function applyMemory(app, vouchers, mem, opt) {
  const log = [];
  CUR_CUSTOMER = opt.customer || '';
  for (const v of vouchers) for (const r of v.rows) {
    if (!r.original || !r.item) continue;
    const k = memKey(app, prepLine(r.original).line, r.weight);
    const d = k && mem.has(k) ? memDecide(mem.get(k), opt.customer) : null;
    if (!d) continue;
    const f = d.e[d.e.length - 1];
    /* دليل قوي = تكرر عند نفس الزبون، أو 3 مرات وأكثر، أو مرة وحدة عنده بآخر مراجعة (≤10 أيام) بلا عكسها.
       غير هيك: اقتراح بالملاحظة بس — ما بنغيّر البند */
    const age = (Date.parse(opt.from || f.date) - Date.parse(f.date)) / 864e5;
    const strong = (d.own && d.n >= 2) || d.n >= 3 || (d.own && d.n === 1 && !d.keepN && age <= 10);
    if (!strong) {
      const tip = `💡 قبل صارت «${f.item} ${wkey(f.weight)}${f.unit}» (${d.n}× ${d.own ? '' : 'عند زبون ثاني '}آخرها ${f.date}) — شوف إذا نفس الشي`;
      r.notes = (r.notes ? r.notes + ' • ' : '') + tip;
      log.push(`💡 ${v.date} ${v.voucher}: «${r.original}» — اقتراح ${f.item} ${wkey(f.weight)}${f.unit} (${d.n}×${d.own ? '' : ' زبون ثاني'})`);
      continue;
    }
    let qty = r.qty, qtyWarn = false;
    /* «نبالي 1 10ك» → «نبالي 2 5ك»: إذا دايمًا حافظت على الكيلوات، منحسب العدد من جديد */
    const q0 = r.qty === '' || r.qty === null || r.qty === undefined ? 1 : +r.qty;
    if (wkey(f.weight) !== wkey(r.weight) && d.e.every(e => e.kilos) && q0 > 0 && +r.weight > 0 && +f.weight > 0)
      qty = +((q0 * +r.weight) / +f.weight).toFixed(3);
    /* «مكدوس 12 1ك» → «مكدوس 1ك كرتونه × 1»: نفس النسبة بالعدد كل مرة */
    else if (d.e.every(e => e.ratio && Math.abs(e.ratio - d.e[0].ratio) < 1e-9) && d.e[0].ratio !== 1 && q0 > 0)
      qty = +(q0 * d.e[0].ratio).toFixed(3);
    if (qty !== r.qty && Math.abs(qty - Math.round(qty)) > 1e-6) qtyWarn = true;
    const was = `${r.item} ${wkey(r.weight)}${r.unit || ''} × ${r.qty}`;
    Object.assign(r, { item: f.item, weight: f.weight, unit: f.unit, qty });
    if (!r.priceFromMsg) r.price = '';
    const keepNotes = String(r.notes || '').split(' • ').filter(x => x && !/صنف غير موجود|ما في «|حدّد الحجم|اعتمدت الحجم|وحّدته مع|فهمته من/.test(x));
    keepNotes.push(`📚 من مراجعتك: كان «${was}» (${d.n}× ${d.own ? '' : 'عند زبون ثاني '}آخرها ${f.date})`
      + (d.n === 1 ? ' — ⚠️ مرة وحدة، تأكد' : '') + (qtyWarn ? ' — ⚠️ العدد طلع كسر، تأكد' : ''));
    r.notes = keepNotes.join(' • ');
    log.push(`📚 ${v.date} ${v.voucher}: «${r.original}» → ${f.item} ${wkey(f.weight)}${f.unit} × ${qty} (${d.n}×${d.keepN ? ` مقابل ${d.keepN} خليته` : ''})`);
  }
  return log;
}

/* ---------- أسعار قرّرها قصي (بتغلب على آخر سعر، إلا السعر المكتوب بالرسالة) ---------- */
/* سعر «عبيد» (التريلة، قرار قصي 20/11). عند بلال بينطبق حتى بلا «عبيد» (27/11)، إلا الهالبينو: بس إذا «مصري». */
const TRUCK = [
  ['دوالي', 10, 12.2], ['دوالي', 8, 12.2], ['جامبو', 10, 12.6], ['ليمون', 10, 8.4], ['ھالبينو', 10, 6.2], ['بيكوال', 10, 14],
  ['اسود مشرح', 10, 12.95], ['محشي جزر', 10, 12.95], ['مصري مشرح سادة', 10, 11.5],
];
/* [صنف, حجم, سعر, اتجاه O/I/*, زبون أو * أو «!زبون» (الكل إلا هو), ملاحظة, طرف (اختياري), مصدر الاسباني (اختياري), تاريخ القرار (اختياري)]
   — من مراجعة 12/12 (قرارات 11/12)، ومحاشي اللبنة من قرار 25/12: رجعت للسعر القديم للكل ما عدا بلال */
const DECISIONS = [
  ['شيري محشي لبنة', 5, 15, '*', '!بلال', 'محاشي اللبنة رجعت للسعر القديم', '', '', '2026-12-25'],
  ['شيري محشي لبنة', 3, 9.1, '*', '!بلال', 'محاشي اللبنة رجعت للسعر القديم', '', '', '2026-12-25'],
  ['مصري مشوي محشي لبنة', 5, 14.9, '*', '!بلال', 'محاشي اللبنة رجعت للسعر القديم', '', '', '2026-12-25'],
  ['مصري مشوي محشي لبنة', 3, 9, '*', '!بلال', 'محاشي اللبنة رجعت للسعر القديم', '', '', '2026-12-25'],
  ['اسود محشي لبنة', 5, 13.75, '*', '!بلال', 'محاشي اللبنة رجعت للسعر القديم', '', '', '2026-12-25'],
  ['مكسيكي محشي لبنة', 5, 13.65, '*', '!بلال', 'محاشي اللبنة رجعت للسعر القديم', '', '', '2026-12-25'],
  ['ورق عنب محشي لبنة', 5, 21, '*', '!بلال', 'محاشي اللبنة رجعت للسعر القديم', '', '', '2026-12-25'],
  ['شيري محشي لبنة', 5, 18, '*', 'بلال', '⚠️ محاشي اللبنة بسعر كشف بلال (الباقي أرخص) — تأكد', '', '', '2026-12-25'], ['شيري محشي لبنة', 3, 10.8, '*', 'بلال', 'محاشي 3ك = 3/5 الجاط', '', '', '2026-12-25'],
  ['مكسيكي محشي لبنة', 5, 18, '*', 'بلال', '⚠️ محاشي اللبنة بسعر كشف بلال (الباقي أرخص) — تأكد', '', '', '2026-12-25'], ['مكسيكي محشي لبنة', 3, 10.8, '*', 'بلال', 'محاشي 3ك = 3/5 الجاط', '', '', '2026-12-25'],
  ['ورق عنب محشي لبنة', 5, 21, '*', 'بلال', '⚠️ محاشي اللبنة بسعر كشف بلال (الباقي أرخص) — تأكد', '', '', '2026-12-25'], ['ورق عنب محشي لبنة', 3, 12.6, '*', 'بلال', 'محاشي 3ك = 3/5 الجاط', '', '', '2026-12-25'],
  ['مصري مشوي محشي لبنة', 5, 19, '*', 'بلال', '⚠️ محاشي اللبنة بسعر كشف بلال (الباقي أرخص) — تأكد', '', '', '2026-12-25'], ['مصري مشوي محشي لبنة', 3, 11.4, '*', 'بلال', 'محاشي 3ك = 3/5 الجاط', '', '', '2026-12-25'],
  ['اسود محشي لبنة', 5, 18, '*', 'بلال', '⚠️ محاشي اللبنة بسعر كشف بلال (الباقي أرخص) — تأكد', '', '', '2026-12-25'], ['اسود محشي لبنة', 3, 10.8, '*', 'بلال', 'محاشي 3ك = 3/5 الجاط', '', '', '2026-12-25'],
  ['زيت', 18, 22.5, 'O', '*', 'زيت 18لتر'], ['زيت', 1, 1.25, 'O', '*', 'زيت بالكيلو'], ['زيت', 30, 35.9, 'O', '*', 'زيت صويا 30ك'],
  ['بندورة مجففة', 5, 15.05, 'O', '*', 'بندورة مجففة 5ك'],
  ['مكدوس', 2, 3.8, '*', '*', 'مكدوس 2ك'], ['مكدوس', 1.5, 4.5, '*', '*', 'مكدوس 1.5ك (7 حبات)'],
  ['مكسيكي', 7, 5.75, 'O', '*', 'مكسيكي 7ك'], ['خيار قزاز', '', 1.2, 'O', '*', 'خيار قزاز للحبة'],
  ['زھره', 1, 0.85, 'O', 'اسلام', 'عبوات لتر ولتر ونص'], ['زھره', 1.5, 0.85, 'O', 'اسلام', 'عبوات لتر ولتر ونص'],
  ['مكسيكي', 1.5, 0.85, 'O', 'اسلام', 'عبوات لتر ولتر ونص'], ['مشكل', 1.5, 0.85, 'O', 'اسلام', 'عبوات لتر ولتر ونص'],
  ['دبس (الفقيه)', 11, 27.5, '*', '*', 'دبس الفقيه كرتونة'], ['مصري مشرح سادة', 5, 6.15, 'O', 'عمار', 'نص سعر الـ10ك (11.5) + 0.4'],
  ['جزر', 1, 0.35, 'I', '*', 'جزر القرية سائب', 'القريه'],
  ['مفلح مشرح', 9.36, 17.5, '*', '*', 'مشرح بندق إدخال وإخراج', '', 'بندق'],
];
/* أسعار ثابتة «لإشعار آخر»: بتنطبق دايماً (ما بيغلبها سعر أحدث بالمراجعة) لحد ما قصي يلغيها. [صنف, حجم, سعر, اتجاه, زبون, ملاحظة, تاريخ القرار] */
const STANDING = [
  ['اسود مخلي', 10, 13.25, 'O', '*', 'اسود مخلي 10ك لإشعار آخر', '18/12'],
];
/* قرار قصي 24/12: إخراج عمار وسعد بنفس سعر اسلام بكل إشي. وبلال من 26/12: كل صنف 5ك أغلى منهم بربع (الجاط الفارغ مش داخل). */
const SAME_AS_ISLAM = new Set(['عمار', 'سعد']);
const BILAL_5K = { from: '2026-12-26', add: 0.25 };
const BASE_DAYS = 30;
/* السعر الأساس لصنف/حجم: آخر أسبوع إله سعر عند اسلام (وإلا عمار/سعد لو anyone) خلال 30 يوم. أكثر من سعر بنفس الأسبوع = many (مصدر مختلف، ما بنخمّن) */
function basePrices(inv, k, before) {
  const day = d => Date.parse(d + 'T00:00:00Z') / 864e5, m = new Map();
  for (const v of inv) {
    if (v.review === true || v.voucher !== 'إخراج' || !v.date || (before && v.date >= before)) continue;
    const g = v.customer === 'اسلام' ? 'اسلام' : SAME_AS_ISLAM.has(v.customer) ? 'غيره' : '';
    if (!g) continue;
    for (const r of v.rows || []) {
      if (!r.item || !(+r.price > 0)) continue;
      const kk = `${g}|${k(r.item)}|${wkey(r.weight)}`;
      if (!m.has(kk)) m.set(kk, []);
      m.get(kk).push({ d: day(v.date), date: v.date, p: +r.price });
    }
  }
  return (r, date, anyone) => {
    for (const g of anyone ? ['اسلام', 'غيره'] : ['اسلام']) {
      const e = (m.get(`${g}|${k(r.item)}|${wkey(r.weight)}`) || []).filter(x => x.d <= day(date) && x.d >= day(date) - BASE_DAYS);
      if (!e.length) continue;
      const last = e.reduce((a, b) => (b.d > a.d ? b : a));
      const wk = d => Math.floor((d - 2) / 7); /* أسبوع السبت ← الجمعة */
      const ps = [...new Set(e.filter(x => wk(x.d) === wk(last.d)).map(x => x.p))];
      return ps.length > 1 ? { many: ps, date: last.date } : { price: last.p, date: last.date };
    }
    return null;
  };
}
/* القرارات أعلاه أسعار أسبوعها: لو قصي راجع سعر أحدث لنفس الصنف/الحجم/الاتجاه بعد هالتاريخ، الأحدث بيغلب */
const DECISIONS_SINCE = '2026-12-12';
function applyPriceRules(app, vouchers, opt, backup) {
  const log = [], k = x => app.call('key', String(x || ''));
  const same = (r, name, w) => k(r.item) === k(name) && wkey(r.weight) === wkey(w);
  const newer = [], custOk = (c, cust) => c === '*' || (c[0] === '!' ? c.slice(1) !== cust : c === cust);
  const srcOf = o => (/اسباني/.test(o) && (o.match(/بندق/) || [])[0]) || '';
  const inv = (backup && (backup.invoices || (backup.data && backup.data.wh_invoices_v1))) || [];
  for (const v of inv) {
    if (v.review === true || !v.date || v.date < DECISIONS_SINCE || (opt.from && v.date >= opt.from)) continue;
    const d = v.voucher === 'إخراج' ? 'O' : 'I';
    for (const r of v.rows || []) if (r.item && r.price != null)
      newer.push({ key: k(r.item) + '|' + wkey(r.weight) + '|' + d, cust: v.customer, date: v.date, price: +r.price, src: srcOf(String(r.original || '')) });
  }
  const base = basePrices(inv, k, opt.from);
  for (const v of vouchers) for (const r of v.rows) {
    if (!r.item || r.priceFromMsg) continue;
    const dir = v.voucher === 'إخراج' || r.ret ? 'O' : 'I';
    let hit = null;
    const truck = dir === 'O' && (r.obeid || (opt.customer === 'بلال' && (!/ھالبينو|هالبينو/.test(r.item) || /مصري/.test(r.original || ''))));
    if (truck) { const t = TRUCK.find(([n, w]) => same(r, n, w)); if (t) hit = [t[2], 'سعر التريلة (عبيد)']; }
    if (!hit) {
      const st = STANDING.find(([n, w, , dd, c]) => same(r, n, w) && (dd === '*' || dd === dir) && (c === '*' || c === opt.customer));
      if (st) hit = [st[2], `قرار قصي ${st[6]}: ${st[5]}`];
    }
    if (!hit) {
      const src = r.spSrc === 'بندق' ? 'بندق' : '';
      const d = DECISIONS.find(([n, w, , dd, c, , party, sp]) => same(r, n, w) && (dd === '*' || dd === dir)
        && custOk(c, opt.customer) && (!party || partyNorm(r.party) === party) && (sp || '') === src);
      if (d) {
        const key = k(r.item) + '|' + wkey(r.weight) + '|' + dir, since = d[8] || '';
        const later = newer.filter(e => e.key === key && e.date > since && custOk(d[4], e.cust) && (!d[7] || e.src === d[7]));
        /* مصدر معروف (بندق): آخر سعر لنفس المصدر، مش آخر سعر للصنف من مصدر ثاني (صار 20.5 بدل 17.5) */
        if (d[7] && later.length) hit = [later.reduce((a, b) => (b.date >= a.date ? b : a)).price, `آخر سعر ${d[7]}`];
        else if (!later.length) hit = [d[2], `قرار قصي ${since ? since.slice(8) + '/' + since.slice(5, 7) : '11/12'}: ${d[5]}`];
      }
    }
    if (dir === 'O') {
      const five = opt.customer === 'بلال' && v.date >= BILAL_5K.from && wkey(r.weight) === '5' && !/لتر/.test(r.unit || '') && !/فارغ|محشي لبن/.test(r.item);
      let warn = '';
      if (!hit && !r.obeid && !r.spSrc && (five || SAME_AS_ISLAM.has(opt.customer))) {
        const bp = base(r, v.date, five);
        if (bp && bp.many) warn = `⚠️ إله أكثر من سعر عند اسلام (${bp.many.join(' / ')}) — حدّد`;
        else if (bp) hit = [bp.price, `${five ? 'سعر الباقي' : 'زي اسلام'} (${bp.date})`];
        else if (five) warn = '⚠️ 5ك بلال: ما في سعر حديث عند الباقي — لازم سعرهم + 0.25';
      }
      if (hit && five) hit = [+(hit[0] + BILAL_5K.add).toFixed(3), `${hit[1]} + ربع لبلال 5ك`];
      if (warn) r.notes = (r.notes ? r.notes + ' • ' : '') + warn;
    }
    if (!hit) continue;
    r.price = hit[0]; r.priceRule = true;
    r.notes = (r.notes ? r.notes + ' • ' : '') + `📌 ${hit[1]} = ${hit[0]}`;
    log.push(`${v.date} ${v.voucher}: ${r.item} ${wkey(r.weight)} → ${hit[0]} (${hit[1]})`);
  }
  return log;
}

/* ---------- المخرجات ---------- */
function custCode(app, name) {
  const c = (app.run('settings').customers || []).find(x => x.name === name);
  return (c && c.code) || crypto.createHash('sha1').update(name).digest('hex').slice(0, 6);
}
function toImport(app, vouchers, opt) {
  const code = custCode(app, opt.customer);
  return {
    kind: 'mefleh-import', v: 1, customer: opt.customer,
    from: opt.from || (vouchers[0] && vouchers[0].date) || '',
    to: opt.to || (vouchers.length && vouchers[vouchers.length - 1].date) || '',
    generatedAt: new Date().toISOString(),
    vouchers: vouchers.map(v => ({
      key: `wa-${code}-${v.date}-${v.voucher === 'إخراج' ? 'O' : 'I'}`,
      date: v.date, voucher: v.voucher,
      rows: v.rows.map(r => ({
        item: r.item, qty: r.qty === '' ? null : +r.qty,
        weight: r.weight === '' ? null : +r.weight, unit: r.unit || '',
        price: r.priceFromMsg || r.priceRule ? +r.price : null, priceFromMsg: !!(r.priceFromMsg || r.priceRule),
        bulk: !!r.bulk, bonus: !!r.bonus,
        notes: r.notes || '', original: r.original || '', src: r.src || 'text',
        msg: `${r.msgTime || ''} ${r.msgHead || ''}`.trim(),
        party: r.party || '', ret: !!r.ret,
      })),
    })),
  };
}

function reviewMd(imp, log, extra) {
  const L = [];
  const fx = n => (n === null || n === '' || isNaN(n) ? '—' : String(+(+n).toFixed(3)));
  L.push(`# مراجعة استيراد واتساب — ${imp.customer}`, '',
    `الفترة: ${imp.from} ← ${imp.to} · ترتيب التاريخ: ${extra.order} · ${imp.vouchers.length} سند`, '');
  const warn = imp.vouchers.reduce((a, v) => a + v.rows.filter(r => /⚠️|ناقص/.test(r.notes)).length, 0);
  L.push(`- بنود بحاجة انتباه: **${warn}**`, `- أسطر فيها أرقام وما انقرت: **${log.skipped.length}**`,
    `- صور فواتير بالفترة: **${log.images.length}**${extra.media.length ? ` (منها ${extra.media.length} ملف موجود بـ media/)` : ' — ⚠️ التصدير بدون وسائط'}`, '');
  for (const v of imp.vouchers) {
    L.push(`## ${v.date} — ${v.voucher} (${v.rows.length} بند)`, '',
      '| الصنف | الوزن | العدد | سعر الرسالة | ملاحظة | السطر الأصلي | الرسالة |', '|---|---|---|---|---|---|---|');
    for (const r of v.rows) {
      const flag = /⚠️|ناقص|💡/.test(r.notes) ? '⚠️ ' : '';
      L.push(`| ${flag}${r.item} | ${fx(r.weight)}${r.unit} | ${fx(r.qty)} | ${r.priceFromMsg ? fx(r.price) : ''} | ${r.notes.replace(/\|/g, '/')} | ${r.original.replace(/\|/g, '/')} | ${r.msg.replace(/\|/g, '/')} |`);
    }
    L.push('');
  }
  if (log.skipped.length) {
    L.push('## أسطر ما انقرت', '');
    log.skipped.forEach(s => L.push(`- ${s.date} ${s.time} — «${s.text}» (${s.why})`));
    L.push('');
  }
  if (log.removed.length || log.merged.length) {
    L.push('## تصحيحات تلقائية', '');
    log.removed.concat(log.merged).forEach(s => L.push('- ' + s));
    L.push('');
  }
  if (log.learned && log.learned.length) {
    L.push('## 📚 من ذاكرة مراجعاتك', '');
    log.learned.forEach(s => L.push('- ' + s));
    L.push('');
  }
  if (log.images.length) {
    L.push('## صور لازم تنقرا (فواتير)', '');
    log.images.forEach(i => L.push(`- ${i.date} ${i.time} ${i.sender}${i.file ? ' — `' + i.file + '`' : ''}${i.caption ? ' — تعليق: «' + i.caption.replace(/\n/g, ' / ') + '»' : ''}${i.notes.length ? ' — 📌 ' + i.notes.join(' ، ') : ''}`));
    L.push('');
  }
  return L.join('\n');
}

/* ---------- المقارنة مع مرجع ---------- */
function compare(app, imp, ref, opt) {
  let refV = Array.isArray(ref) ? ref : (ref.invoices || []);
  const cust = opt.customer || imp.customer;
  refV = refV.filter(v => (!v.customer || v.customer === cust)
    && (!(opt.from || imp.from) || v.date >= (opt.from || imp.from)) && (!(opt.to || imp.to) || v.date <= (opt.to || imp.to))
    && (!opt.voucher || v.voucher === opt.voucher));
  const k = r => app.call('key', app.call('applyBusinessRules', String(r.item || '')).name) + '@' + (r.weight === null || r.weight === undefined || r.weight === '' ? '' : +r.weight);
  const bag = vs => {
    const m = new Map();
    vs.forEach(v => (v.rows || []).forEach(r => {
      const kk = v.date + '|' + v.voucher + '|' + k(r);
      const e = m.get(kk) || { date: v.date, voucher: v.voucher, item: r.item, weight: r.weight, qty: 0 };
      e.qty += +r.qty || 0; m.set(kk, e);
    }));
    return m;
  };
  const from = opt.from || imp.from, to = opt.to || imp.to;
  const ours = bag(imp.vouchers.filter(v => (!opt.voucher || v.voucher === opt.voucher)
    && (!from || v.date >= from) && (!to || v.date <= to)));
  const theirs = bag(refV);
  const res = { match: [], qtyDiff: [], missing: [], extra: [] };
  for (const [kk, e] of theirs) {
    const o = ours.get(kk);
    if (!o) res.missing.push(e);
    else if (Math.abs(o.qty - e.qty) > 1e-6) res.qtyDiff.push({ ...e, ours: o.qty });
    else res.match.push(e);
  }
  for (const [kk, e] of ours) if (!theirs.has(kk)) res.extra.push(e);
  return res;
}

/* ---------- CLI ---------- */
function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mdy' || a === '--dmy') o.order = a.slice(2);
    else if (a === '--no-memory') o['no-memory'] = true;
    else if (a.startsWith('--')) o[a.slice(2)] = argv[++i];
    else o._.push(a);
  }
  return o;
}
function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = args(rest);
  let backup = o.backup ? JSON.parse(fs.readFileSync(o.backup, 'utf8')) : null;
  /* نسخة مسحوبة من فايربيس ({data:{wh_items_v1,…}}) = نفس النسخة الاحتياطية */
  if (backup && backup.data && !backup.items) backup = { items: backup.data.wh_items_v1,
    settings: backup.data.wh_settings_v1, invoices: backup.data.wh_invoices_v1 };
  const app = loadApp(backup);
  if (cmd === 'parse') {
    if (!o._[0] || !o.customer) throw new Error('الاستخدام: parse <chat> --customer <اسم الزبون>');
    const out = o.out || path.join(ROOT, 'imports', 'out');
    fs.mkdirSync(out, { recursive: true });
    const { txt, media } = readChat(o._[0], out);
    const { order, msgs } = splitMessages(txt, o.order);
    const { vouchers, log } = chatToVouchers(app, msgs, o);
    if (o.photos) {
      const plog = mergePhotos(app, vouchers, log.images, fs.readFileSync(o.photos, 'utf8'));
      plog.forEach(t => log.skipped.push({ date: '', time: '', text: t, why: 'ملف الصور' }));
      /* صورة أو PDF بالفترة ما إله «# رقم» بملف الصور = انسقط من التفريغ (صار مع PDF «مكة» 05/11) */
      const refs = new Set((fs.readFileSync(o.photos, 'utf8').match(/^#\s*(\S+)/gm) || []).map(h => h.replace(/^#\s*/, '').slice(0, 8)));
      const missed = log.images.filter(i => i.file && /\.(jpe?g|png|webp|heic|pdf)$/i.test(i.file) && !/STICKER/i.test(i.file) && !refs.has(i.file.slice(0, 8)));
      missed.forEach(i => log.skipped.push({ date: i.date, time: i.time, text: i.file + (i.caption ? ' — ' + i.caption : ''), why: 'صورة/PDF مش مفرّغة بملف الصور' }));
      if (missed.length) console.log(`⚠️ ${missed.length} صورة/PDF بالفترة مش مفرّغة بملف الصور: ` + missed.map(i => i.file.slice(0, 8) + (/\.pdf$/i.test(i.file) ? ' (PDF)' : '')).join('، '));
    }
    log.removed.push(...bucket8(app, vouchers));
    if (OUT_ONLY.has(o.customer)) {
      const drop = vouchers.filter(v => v.voucher === 'إدخال');
      drop.forEach(v => log.removed.push(`${v.date}: تخطيت إدخال ${o.customer} (${v.rows.length} بند) — منسجّله إخراج بس`));
      vouchers.splice(0, vouchers.length, ...vouchers.filter(v => v.voucher !== 'إدخال'));
    }
    if (backup && !o['no-memory']) {
      const { mem, n } = learnMemory(app, backup, o);
      log.learned = applyMemory(app, vouchers, mem, o);
      log.memN = n;
    }
    log.priced = applyPriceRules(app, vouchers, o, backup);
    if (log.priced.length) console.log(`📌 أسعار قرارات/تريلة: ${log.priced.length} بند`);
    const imp = toImport(app, vouchers, o);
    fs.writeFileSync(path.join(out, 'import.json'), JSON.stringify(imp, null, 1));
    fs.writeFileSync(path.join(out, 'review.md'), reviewMd(imp, log, { order, media }));
    const n = imp.vouchers.reduce((a, v) => a + v.rows.length, 0);
    if (log.learned) console.log(`📚 الذاكرة: ${log.memN} بند راجعته قبل · طبّقت ${log.learned.filter(x => x.startsWith('📚')).length} تصحيح · ${log.learned.filter(x => x.startsWith('💡')).length} اقتراح`);
    console.log(`✅ ${msgs.length} رسالة → ${imp.vouchers.length} سند / ${n} بند · صور: ${log.images.length} · ما انقرى: ${log.skipped.length}`);
    console.log('   ' + path.join(out, 'import.json') + '\n   ' + path.join(out, 'review.md'));
  } else if (cmd === 'compare') {
    const imp = JSON.parse(fs.readFileSync(o._[0], 'utf8'));
    const ref = JSON.parse(fs.readFileSync(o._[1], 'utf8'));
    const r = compare(app, imp, ref, o);
    const tot = r.match.length + r.qtyDiff.length + r.missing.length;
    console.log(`مطابق: ${r.match.length}/${tot} · فرق بالعدد: ${r.qtyDiff.length} · ناقص عندنا: ${r.missing.length} · زايد عندنا: ${r.extra.length}`);
    const show = (t, a, f) => { if (a.length) { console.log('\n' + t); a.forEach(e => console.log('  ' + f(e))); } };
    show('فرق بالعدد:', r.qtyDiff, e => `${e.date} ${e.voucher} ${e.item} ${e.weight ?? ''} — المرجع ${e.qty} / إحنا ${e.ours}`);
    show('ناقص عندنا:', r.missing, e => `${e.date} ${e.voucher} ${e.item} ${e.weight ?? ''} ×${e.qty}`);
    show('زايد عندنا:', r.extra, e => `${e.date} ${e.voucher} ${e.item} ${e.weight ?? ''} ×${e.qty}`);
  } else {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 22).join('\n'));
  }
}

if (require.main === module) {
  try { main(); } catch (e) { console.error('❌ ' + (e && e.message || e)); process.exit(1); }
}
module.exports = { loadApp, normChat, splitMessages, chatToVouchers, mergePhotos, prepLine, toImport, compare, learnMemory, applyMemory, applyPriceRules };
