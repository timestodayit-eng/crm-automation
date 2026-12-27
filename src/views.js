// প্যানেলের HTML (সার্ভার থেকেই তৈরি, আলাদা বিল্ড লাগে না)

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const bn = (n) => String(n ?? 0).replace(/\d/g, (d) => '০১২৩৪৫৬৭৮৯'[d]);

const STATUS = {
  queued: ['লাইনে আছে', 'amber'],
  sent: ['পাঠানো হয়েছে', 'green'],
  dry_run: ['টেস্ট (পাঠানো হয়নি)', 'blue'],
  failed: ['ব্যর্থ', 'red'],
  skipped: ['বাদ', 'gray'],
};

function statusPill(s) {
  const [label, color] = STATUS[s] || [s, 'gray'];
  return `<span class="pill ${color}">${esc(label)}</span>`;
}

const CSS = `
/* রঙের নিয়ম: এখানে শুধু "ভূমিকা" (পটভূমি, লেখা, বোতাম, অবস্থা) ঠিক করা — বাকি সব জায়গা এই নামগুলোই ব্যবহার করে।
   দিন আর রাত, দুই মোডেই প্রতিটা লেখা তার পটভূমির সাথে অন্তত ৪.৫:১ কনট্রাস্ট রাখে (ঘরের বর্ডার ৩:১)। */
:root{--bg:#f3f5f4;--card:#fff;--field:#fff;--ink:#17201d;--muted:#5f6965;--line:#e1e5e3;--field-line:#868f8b;--accent:#0b6e5f;--accent-ink:#fff;--accent-soft:#e0f1ed;
--head:#14312b;--head-ink:#fff;--head-muted:#c4d3ce;--head-line:#3a564f;--brand:#7fd4c3;--th:#f7f9f8;--hover:#f7f9f8;--code-bg:#17201d;--code-ink:#e6ecea;
--green:#17693c;--green-bg:#e3f3e9;--red:#a8231c;--red-bg:#fbe6e4;--amber:#7a4f00;--amber-bg:#fcefd2;--blue:#1b5699;--blue-bg:#e4eefa;--gray:#535a57;--gray-bg:#ecefed;
--danger:#a8231c;--danger-ink:#fff;--ring:rgb(0 0 0/.07);--shade:rgb(0 0 0/.06);color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#0f1513;--card:#18201d;--field:#111815;--ink:#e6ecea;--muted:#9aa6a1;--line:#2a3531;--field-line:#6f7b76;--accent:#4fc3ad;--accent-ink:#06211c;--accent-soft:#17352f;
--head:#0a0f0d;--head-ink:#fff;--head-muted:#b9c6c1;--head-line:#2f3b37;--brand:#7fd4c3;--th:#1c2522;--hover:#1e2825;--code-bg:#0a0f0d;--code-ink:#dfe7e4;
--green:#7fd6a1;--green-bg:#16301f;--red:#f29a93;--red-bg:#3a1a18;--amber:#e8bd62;--amber-bg:#34290f;--blue:#8fbcf2;--blue-bg:#162a42;--gray:#b3bcb8;--gray-bg:#252d2a;
--danger:#f29a93;--danger-ink:#2a0d0b;--ring:rgb(255 255 255/.08);--shade:rgb(0 0 0/.4);color-scheme:dark}}
:root[data-theme=dark]{--bg:#0f1513;--card:#18201d;--field:#111815;--ink:#e6ecea;--muted:#9aa6a1;--line:#2a3531;--field-line:#6f7b76;--accent:#4fc3ad;--accent-ink:#06211c;--accent-soft:#17352f;
--head:#0a0f0d;--head-ink:#fff;--head-muted:#b9c6c1;--head-line:#2f3b37;--brand:#7fd4c3;--th:#1c2522;--hover:#1e2825;--code-bg:#0a0f0d;--code-ink:#dfe7e4;
--green:#7fd6a1;--green-bg:#16301f;--red:#f29a93;--red-bg:#3a1a18;--amber:#e8bd62;--amber-bg:#34290f;--blue:#8fbcf2;--blue-bg:#162a42;--gray:#b3bcb8;--gray-bg:#252d2a;
--danger:#f29a93;--danger-ink:#2a0d0b;--ring:rgb(255 255 255/.08);--shade:rgb(0 0 0/.4);color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;font-family:"Hind Siliguri",system-ui,sans-serif;background:var(--bg);color:var(--ink);font-size:15px;line-height:1.55}
a{color:var(--accent);text-decoration:none;-webkit-tap-highlight-color:transparent}
header.top{background:var(--head);color:var(--head-ink);padding:0 16px;position:sticky;top:0;z-index:5;border-bottom:1px solid var(--head-line)}
header.top .in{max-width:1180px;margin:0 auto;display:flex;align-items:center;gap:10px;height:56px}
header.top .brand{font-weight:700;font-size:17px;color:var(--head-ink);margin-right:auto}
header.top .brand span{color:var(--brand)}
header.top button,header.top .hbtn{background:transparent;color:var(--head-muted);border:1px solid var(--head-line);padding:5px 12px;border-radius:8px;cursor:pointer;font:inherit;font-size:14px;-webkit-tap-highlight-color:transparent}
main{max-width:1180px;margin:0 auto;padding:24px 16px 60px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:0 0 12px}
.sub{color:var(--muted);margin:0 0 20px}
.card,.stat{background:var(--card);border:1px solid transparent;box-shadow:0 0 0 1px var(--ring),0 1px 2px -1px var(--shade),0 2px 4px var(--shade);border-radius:12px}
.card{padding:18px;margin-bottom:18px}
.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fill,minmax(170px,1fr))}
.stat{padding:14px}
.stat b{display:block;font-size:26px;line-height:1.2;font-variant-numeric:tabular-nums}.stat small{color:var(--muted)}
.sites{display:grid;gap:14px;grid-template-columns:repeat(auto-fill,minmax(320px,1fr))}
.site-card h2{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tabs{display:flex;gap:4px;flex-wrap:wrap;margin:0 0 20px}
.tabs a{padding:7px 14px;color:var(--muted);border-radius:999px;font-weight:600}
.tabs a.on{color:var(--accent);background:var(--accent-soft)}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--muted);font-size:13px;background:var(--th)}
.scroll{overflow-x:auto;overscroll-behavior-x:contain}
.pill{display:inline-block;padding:1px 9px;border-radius:999px;font-size:12.5px;font-weight:600;white-space:nowrap}
.green{color:var(--green);background:var(--green-bg)}.red{color:var(--red);background:var(--red-bg)}.amber{color:var(--amber);background:var(--amber-bg)}
.blue{color:var(--blue);background:var(--blue-bg)}.gray{color:var(--gray);background:var(--gray-bg)}
.btn{display:inline-block;background:var(--accent);color:var(--accent-ink);border:1px solid transparent;border-radius:8px;padding:7px 16px;font:inherit;font-weight:600;cursor:pointer;font-size:14px;-webkit-tap-highlight-color:transparent}
.btn:active{filter:brightness(.94)}
.btn.ghost{background:var(--card);color:var(--ink);border-color:var(--field-line)}
.btn.danger{background:var(--danger);color:var(--danger-ink)}.btn.small{padding:3px 10px;font-size:13px}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
input[type=text],input[type=url],input[type=password],input[type=number],input[type=time],input[type=date],input[type=search],textarea,select{font:inherit;border:1px solid var(--field-line);border-radius:8px;padding:7px 10px;background:var(--field);color:var(--ink);width:100%}
input:focus-visible,textarea:focus-visible,select:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
input[type=checkbox]{accent-color:var(--accent)}
textarea{min-height:90px}
label.f{display:block;margin-bottom:14px}label.f>span{display:block;font-weight:600;margin-bottom:4px}
.help{color:var(--muted);font-size:13px;margin-top:3px}
.switch{display:flex;gap:8px;align-items:center;font-weight:600}
.switch input{width:18px;height:18px}
.flash{padding:10px 14px;border-radius:8px;margin-bottom:16px}
.flash.ok{background:var(--green-bg);color:var(--green)}.flash.err{background:var(--red-bg);color:var(--red)}
.form-grid{display:grid;gap:0 20px;grid-template-columns:repeat(auto-fill,minmax(300px,1fr))}
.msg{max-width:380px;white-space:pre-wrap;color:var(--ink)}
.muted{color:var(--muted)}.nowrap{white-space:nowrap}
.login{max-width:360px;margin:80px auto}
.warn{background:var(--amber-bg);color:var(--amber);border-radius:8px;padding:10px 14px;margin-bottom:16px}
.sep{margin-top:10px;padding-top:10px;border-top:1px solid var(--line)}
pre.code{background:var(--code-bg);color:var(--code-ink);padding:14px;border-radius:8px;overflow:auto;overscroll-behavior:contain;max-height:420px;font-size:13px;line-height:1.5}
@media (hover:hover){a:hover{text-decoration:underline}.tabs a:hover{text-decoration:none;color:var(--ink)}.tabs a.on:hover{color:var(--accent)}.btn:hover{filter:brightness(1.08);text-decoration:none}.btn.ghost:hover{filter:none;background:var(--hover)}header.top button:hover,header.top .hbtn:hover{color:var(--head-ink);text-decoration:none}tr:hover td{background:var(--hover)}}
@media (max-width:600px){main{padding:16px 12px}h1{font-size:20px}th,td{padding:7px 6px}}
`;

// পেজ আঁকার আগেই বেছে রাখা মোড বসানো (ঝলক এড়াতে); না বাছলে ফোন/কম্পিউটারের নিজের দিন-রাত মোড অনুসরণ করে
const THEME_HEAD = `<script>try{var t=localStorage.getItem('theme');if(t==='dark'||t==='light')document.documentElement.dataset.theme=t}catch(e){}</script>`;
const THEME_SCRIPT = `<script>(function(){var b=document.getElementById('theme'),r=document.documentElement;
function dark(){return r.dataset.theme?r.dataset.theme==='dark':matchMedia('(prefers-color-scheme: dark)').matches}
function show(){var d=dark();b.textContent=d?'☀ দিন':'☾ রাত';b.setAttribute('aria-label',d?'দিনের মোডে যান':'রাতের মোডে যান')}
b.addEventListener('click',function(){var t=dark()?'light':'dark';r.dataset.theme=t;try{localStorage.setItem('theme',t)}catch(e){}show()});show()})()</script>`;

function layout({ title, body, flash, user }) {
  const fl = flash ? `<div class="flash ${flash.type === 'err' ? 'err' : 'ok'}">${esc(flash.text)}</div>` : '';
  return `<!doctype html><html lang="bn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} — মিসড কল SMS</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Hind+Siliguri:wght@400;600;700&display=swap" rel="stylesheet">
<style>${CSS}</style>${THEME_HEAD}</head><body>
<header class="top"><div class="in"><a class="brand" href="/">মিসড কল <span>অটো-SMS ও কল</span></a>
<button type="button" id="theme">☾ রাত</button>
${user ? `<a class="hbtn" href="/password">পাসওয়ার্ড</a><form method="post" action="/logout"><button>লগআউট</button></form>` : ''}</div></header>
<main>${fl}${body}</main>${THEME_SCRIPT}</body></html>`;
}

function siteTabs(site, active) {
  const t = [
    ['', 'সারাংশ'],
    ['/calls', 'মিসড কল'],
    ['/agents', 'এজেন্ট'],
    ['/callers', 'কলার'],
    ['/sms', 'SMS লগ'],
    ['/voice', 'ভয়েস কল'],
    ['/events', 'ইভেন্ট'],
    ['/settings', 'সেটিংস'],
  ];
  return `<div class="row" style="justify-content:space-between;margin-bottom:6px"><div><a href="/" class="muted">← সব সাইট</a>
<h1>${esc(site.name)} ${site.enabled ? '<span class="pill green">চালু</span>' : '<span class="pill gray">বন্ধ</span>'}
${site.dry_run ? '<span class="pill blue">টেস্ট মোড</span>' : ''}</h1></div></div>
<nav class="tabs">${t.map(([p, l]) => `<a href="/sites/${site.id}${p}" class="${active === p ? 'on' : ''}">${l}</a>`).join('')}</nav>`;
}

function settingField(s, value) {
  const name = `name="${s.key}"`;
  const help = s.help ? `<div class="help">${esc(s.help)}</div>` : '';
  if (s.type === 'bool') {
    return `<label class="f"><span class="switch"><input type="hidden" ${name} value="0"><input type="checkbox" ${name} value="1" ${value ? 'checked' : ''}> ${esc(s.label)}</span>${help}</label>`;
  }
  if (s.type === 'select') {
    const opts = s.options.map(([v, l]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(l)}</option>`).join('');
    return `<label class="f"><span>${esc(s.label)}</span><select ${name}>${opts}</select>${help}</label>`;
  }
  if (s.type === 'textarea') {
    return `<label class="f" style="grid-column:1/-1"><span>${esc(s.label)}</span><textarea ${name} rows="4">${esc(value)}</textarea>${help}</label>`;
  }
  if (s.type === 'secret') {
    return `<label class="f"><span>${esc(s.label)}</span><input type="password" ${name} autocomplete="new-password" placeholder="${value ? '•••••••• (রাখা আছে — বদলাতে নতুনটা লিখুন)' : 'দেওয়া নেই'}">${help}</label>`;
  }
  const type = s.type === 'int' ? 'number' : s.type === 'time' ? 'time' : s.type === 'url' ? 'url' : 'text';
  const extra = s.type === 'int' ? `min="${s.min}" max="${s.max}"` : '';
  return `<label class="f"><span>${esc(s.label)}</span><input type="${type}" ${name} value="${esc(value)}" ${extra}>${help}</label>`;
}

module.exports = { esc, bn, layout, siteTabs, statusPill, settingField };
