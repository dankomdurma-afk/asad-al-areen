/* ============================================================
   أسد العرين — سيرفر المرحلة ٢ (بدون أي مكتبات خارجية)
   شغّله بـ:  node --env-file=.env server.js
   وافتح:     http://localhost:3000
   ============================================================ */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/* ---------- الإعدادات ---------- */
const PORT = Number(process.env.PORT || 3000);
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const MAIL_FROM = process.env.MAIL_FROM || 'onboarding@resend.dev';

const CODE_TTL_MS = 10 * 60 * 1000;   // الكود بيموت بعد ١٠ دقايق
const MAX_ATTEMPTS = 5;               // ٥ محاولات للكود الواحد
const RESEND_COOLDOWN_MS = 60 * 1000; // كود جديد كل دقيقة بالكتير
const MAX_SENDS_PER_HOUR = 10;        // حد أقصى لكل IP في الساعة

/* ---------- الذاكرة المؤقتة ----------
   ملاحظة تعليمية: التخزين في الذاكرة بيضيع لما السيرفر يقيف.
   المرحلة الجاية: نفس البيانات في قاعدة بيانات (SQLite مثلاً). */
const codes = new Map();     // email -> { hash, salt, expiresAt, attempts, lastSentAt }
const sendsByIp = new Map(); // ip -> [timestamps]

/* ---------- أدوات ---------- */
const hash = (salt, code) =>
  crypto.createHash('sha256').update(salt + ':' + code).digest('hex');

const isEmail = (v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim());

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 10000) { req.destroy(); reject(new Error('too large')); }
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

/* ---------- إرسال الإيميل ---------- */
async function sendEmail(to, code) {
  if (!RESEND_API_KEY) {
    // وضع التطوير: ما في مفتاح، فبنطبع الكود في الطرفية بس
    console.log('\n  [تطوير] كود التحقق لـ ' + to + ' هو: ' + code + '\n');
    return { dev: true };
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + RESEND_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: MAIL_FROM,
      to: [to],
      subject: 'كود التحقق — أسد العرين',
      html:
        '<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;font-size:16px;line-height:1.8">' +
        '<p>أهلاً،</p><p>كود التحقق بتاعك هو:</p>' +
        '<p style="font-size:32px;font-weight:bold;letter-spacing:6px;margin:16px 0">' + code + '</p>' +
        '<p>الكود صالح لمدة ١٠ دقايق. لو ما طلبتو، تجاهل الرسالة دي.</p>' +
        '<p style="color:#888;font-size:13px">أسد العرين — مشروع تعليمي</p></div>',
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error('فشل إرسال الإيميل: ' + res.status + ' ' + text);
  }
  return { dev: false };
}

/* ---------- المسارات ---------- */
async function handleSendCode(req, res, ip) {
  const body = await readBody(req);
  const email = String(body.email || '').trim().toLowerCase();

  if (!isEmail(email)) return json(res, 400, { ok: false, message: 'البريد ما صحيح.' });

  const now = Date.now();

  // حد أقصى لكل IP
  const hits = (sendsByIp.get(ip) || []).filter((t) => now - t < 60 * 60 * 1000);
  if (hits.length >= MAX_SENDS_PER_HOUR) {
    return json(res, 429, { ok: false, message: 'طلبات كثيرة. جرّب بعد شوية.' });
  }

  // منع الطلبات المتكررة السريعة
  const existing = codes.get(email);
  if (existing && now - existing.lastSentAt < RESEND_COOLDOWN_MS) {
    return json(res, 429, { ok: false, message: 'استنى دقيقة قبل ما تطلب كود جديد.' });
  }

  // ١) كود عشوائي حقيقي من مكتبة التشفير
  const code = String(crypto.randomInt(100000, 1000000));
  const salt = crypto.randomBytes(16).toString('hex');

  // ٢) بنخزن النسخة المشفّرة بس — الكود نفسه ما بنخزنو
  codes.set(email, {
    hash: hash(salt, code),
    salt,
    expiresAt: now + CODE_TTL_MS,
    attempts: 0,
    lastSentAt: now,
  });
  sendsByIp.set(ip, [...hits, now]);

  // ٣) نبعته على الإيميل
  try {
    const result = await sendEmail(email, code);
    // مهم: الكود ما بيرجع في الرد أبداً
    return json(res, 200, { ok: true, dev: !!result.dev });
  } catch (err) {
    console.error(err.message);
    return json(res, 502, { ok: false, message: 'ما قدرنا نرسل الإيميل. جرّب تاني.' });
  }
}

async function handleVerifyCode(req, res) {
  const body = await readBody(req);
  const email = String(body.email || '').trim().toLowerCase();
  const code = String(body.code || '').trim();

  if (!isEmail(email) || !/^\d{6}$/.test(code)) {
    return json(res, 400, { ok: false, message: 'بيانات ناقصة أو غير صحيحة.' });
  }

  const record = codes.get(email);
  if (!record) {
    return json(res, 400, { ok: false, message: 'ما في كود لهذا البريد. اطلب كود جديد.' });
  }
  if (Date.now() > record.expiresAt) {
    codes.delete(email);
    return json(res, 400, { ok: false, message: 'الكود انتهت صلاحيته. اطلب كود جديد.' });
  }
  if (record.attempts >= MAX_ATTEMPTS) {
    codes.delete(email);
    return json(res, 429, { ok: false, message: 'محاولات كثيرة. اطلب كود جديد.' });
  }

  record.attempts += 1;

  // مقارنة آمنة ضد هجمات التوقيت
  const a = Buffer.from(hash(record.salt, code), 'hex');
  const b = Buffer.from(record.hash, 'hex');
  const match = a.length === b.length && crypto.timingSafeEqual(a, b);

  if (!match) {
    const left = MAX_ATTEMPTS - record.attempts;
    const leftText = left === 1 ? 'محاولة واحدة' : left + ' محاولات';
    return json(res, 400, {
      ok: false,
      message: left > 0 ? 'الكود ما صحيح. باقي ليك ' + leftText + '.' : 'محاولات كثيرة. اطلب كود جديد.',
    });
  }

  codes.delete(email); // الكود بيستخدم مرة واحدة بس
  return json(res, 200, { ok: true });
}

/* ---------- الملفات الثابتة ---------- */
function serveIndex(res) {
  // بندور على index.html جنب server.js، ولو ما لقيناه بندور في المجلد اللي فوق.
  // كده نفس الملف بيشتغل في الترتيبين: server/index.html أو index.html في الجذر.
  const candidates = [path.join(__dirname, 'index.html'), path.join(__dirname, '..', 'index.html')];
  let file = candidates.find((f) => fs.existsSync(f));

  // لو الاسم اتغيّر (زي ما بيصير لما ترفع الملف من واتساب)، بندور على أي ملف .html
  if (!file) {
    try {
      const html = fs.readdirSync(__dirname).filter((f) => f.toLowerCase().endsWith('.html'));
      if (html.length) file = path.join(__dirname, html[0]);
    } catch (_) {}
  }
  if (!file) file = candidates[0];
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ما لقينا index.html — تأكد إنو في المجلد اللي فوق server/.');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

/* ---------- السيرفر ---------- */
const server = http.createServer(async (req, res) => {
  const ip = req.socket.remoteAddress || 'unknown';
  const url = new URL(req.url, 'http://localhost');

  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return serveIndex(res);
    }
    if (req.method === 'POST' && url.pathname === '/api/send-code') {
      return await handleSendCode(req, res, ip);
    }
    if (req.method === 'POST' && url.pathname === '/api/verify-code') {
      return await handleVerifyCode(req, res);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ما في شي هنا.');
  } catch (err) {
    json(res, 400, { ok: false, message: 'طلب غير صالح.' });
  }
});

server.listen(PORT, () => {
  console.log('\n  أسد العرين شغال على: http://localhost:' + PORT);
  console.log('  وضع البريد: ' + (RESEND_API_KEY ? 'إرسال حقيقي عبر Resend' : 'تطوير — الكود بيطبع هنا في الطرفية'));
  console.log('  للإيقاف: Ctrl + C\n');
});
