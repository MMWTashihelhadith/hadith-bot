// ============================================================
//  تحقّق من الحديث — الخادم (Cloudflare Worker)
//  © 2026 محمد الأمين المرتجي الوافي — جميع الحقوق محفوظة
//
//  يقوم بثلاثة أعمال:
//   1) بوت تيليجرام: نص، صوت، فيديو → حكم الحديث من الدرر السنية
//   2) /transcribe : يحوّل مقطع صوت/فيديو مرفوع من الموقع إلى نص
//   3) /dorar      : وسيط مضمون للموسوعة الحديثية للدرر السنية
//
//  الإعدادات (Settings → Variables and Secrets):
//   BOT_TOKEN       (سري)  رمز البوت من BotFather
//   OPENAI_API_KEY  (سري)  مفتاح OpenAI لتحويل الصوت إلى نص
//   WEBHOOK_SECRET  (سري)  أي كلمة سر طويلة من اختيارك
//   SITE_URL        (نص)   رابط موقعك
// ============================================================

const DORAR = "https://dorar.net/dorar_api.json?skey=";
const MAX_BYTES = 20 * 1024 * 1024;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin, env);

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    try {
      if (url.pathname === "/" || url.pathname === "") {
        return text("✅ خادم «تحقّق من الحديث» يعمل.\nالبوت: " + (env.BOT_TOKEN ? "مفعّل" : "غير مفعّل") +
          "\nتحويل الصوت: " + (env.OPENAI_API_KEY ? "OpenAI" : env.AI ? "Cloudflare AI" : "غير مفعّل"));
      }

      // ---- وسيط الدرر السنية للموقع ----
      if (url.pathname === "/dorar") {
        const q = (url.searchParams.get("q") || "").trim().slice(0, 200);
        if (!q) return json({ error: "q" }, 400, cors);
        const data = await dorarRaw(q);
        return json(data, 200, { ...cors, "Cache-Control": "public, max-age=86400" });
      }

      // ---- فحص الاتصال بالدرر (للتشخيص) ----
      if (url.pathname === "/test") {
        const q = (url.searchParams.get("q") || "انما الاعمال بالنيات").trim().slice(0, 200);
        const diag = [];
        let n = -1, err = "";
        try { n = parseDorar((await dorarRaw(q, diag)).ahadith.result || "").length; } catch (e) { err = String(e.message || e); }
        return json({ colo: request.cf && request.cf.colo, query: q, results: n, error: err, attempts: diag }, 200, cors);
      }

      // ---- بحث كامل (نص → أحاديث مستخرجة → نتائج) ----
      if (url.pathname === "/check" && request.method === "POST") {
        if (!allowed(origin, env)) return json({ error: "origin" }, 403, cors);
        const body = await request.json();
        const out = await checkText(String(body.text || "").slice(0, 6000), env);
        return json(out, 200, cors);
      }

      // ---- تحويل مقطع مرفوع إلى نص ----
      if (url.pathname === "/transcribe" && request.method === "POST") {
        if (!allowed(origin, env)) return json({ error: "origin" }, 403, cors);
        const form = await request.formData();
        const file = form.get("file");
        if (!file || typeof file === "string") return json({ error: "file" }, 400, cors);
        if (file.size > MAX_BYTES) return json({ error: "size" }, 413, cors);
        const buf = await file.arrayBuffer();
        const transcript = await transcribe(buf, file.name || "clip.mp4", file.type, env);
        const hadiths = await extractHadiths(transcript, env);
        return json({ text: transcript, hadiths }, 200, cors);
      }

      // ---- تفعيل البوت مرة واحدة ----
      if (url.pathname === "/setup") {
        if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) return text("❌ أضف BOT_TOKEN و WEBHOOK_SECRET أولاً.");
        if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) return text("❌ أضف ?key= ثم كلمة السر WEBHOOK_SECRET في آخر الرابط.");
        const hook = url.origin + "/telegram";
        const r1 = await tg(env, "setWebhook", {
          url: hook, secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message"], drop_pending_updates: true,
        });
        await tg(env, "setMyCommands", { commands: [
          { command: "start", description: "طريقة الاستعمال" },
          { command: "site", description: "رابط موقع التحقق" },
        ]});
        await tg(env, "setMyDescription", { description:
          "أرسل لي أي حديث: نصاً، أو رسالة صوتية، أو فيديو، أو أعد توجيه المنشور كما هو، وسأخبرك بحكم العلماء عليه من الموسوعة الحديثية للدرر السنية.\n\nإعداد: محمد الأمين المرتجي الوافي" });
        return text(r1.ok ? "✅ تم تفعيل البوت بنجاح. افتح تيليجرام وأرسل /start للبوت." : "❌ " + JSON.stringify(r1));
      }

      // ---- رسائل تيليجرام ----
      if (url.pathname === "/telegram" && request.method === "POST") {
        if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
        const update = await request.json();
        ctx.waitUntil(handleUpdate(update, env).catch(e => console.log("ERR", e && e.stack || e)));
        return new Response("ok");
      }

      return text("not found", 404);
    } catch (e) {
      console.log("ERR", e && e.stack || e);
      return json({ error: String(e && e.message || e) }, 500, cors);
    }
  },
};

// ============================================================
//  تيليجرام
// ============================================================
async function handleUpdate(update, env) {
  const m = update.message;
  if (!m || !m.chat) return;
  const chat = m.chat.id;
  const site = env.SITE_URL || "https://mmwtashihelhadith.github.io/hadith/MMWTashihelhadith.html";
  const t = (m.text || m.caption || "").trim();

  if (t === "/start" || t.startsWith("/start ")) {
    return send(env, chat,
      "السلام عليكم ورحمة الله 🌿\n\n" +
      "أرسل لي أي حديث وصلك، بأي طريقة:\n" +
      "• ✍️ نصاً مكتوباً\n" +
      "• 🎤 رسالة صوتية (اقرأ الحديث بصوتك)\n" +
      "• 🎬 فيديو أو مقطعاً صوتياً\n" +
      "• ↪️ أو أعد توجيه المنشور من واتساب أو أي مجموعة كما هو\n\n" +
      "وسأرد عليك بحكم العلماء من الموسوعة الحديثية للدرر السنية بإذن الله.\n\n" +
      "«كفى بالمرء كذباً أن يحدّث بكل ما سمع» — رواه مسلم\n\n" +
      "إعداد: محمد الأمين المرتجي الوافي — ادعوا له 🤍\n" + site);
  }
  if (t === "/site") return send(env, chat, "🔍 موقع التحقق من الحديث:\n" + site);
  if (t === "/diag") {
    const diag = []; let n = -1, err = "";
    try { n = parseDorar((await dorarRaw("انما الاعمال بالنيات", diag)).ahadith.result || "").length; } catch (e) { err = String(e.message || e); }
    return send(env, chat, "diag\nresults: " + n + "\nerror: " + err + "\n" + JSON.stringify(diag).slice(0, 600));
  }

  const media = m.voice || m.audio || m.video || m.video_note ||
    (m.document && /^(audio|video)\//.test(m.document.mime_type || "") ? m.document : null);

  let transcript = "";
  if (media) {
    if (media.file_size && media.file_size > MAX_BYTES) {
      return send(env, chat, "⚠️ المقطع أكبر من 20 ميغابايت. أرسل جزءاً أقصر منه فيه الحديث، أو سجّل الحديث بصوتك 🎤.");
    }
    await tg(env, "sendChatAction", { chat_id: chat, action: "typing" });
    const wait = await send(env, chat, "⏳ أستمع إلى المقطع وأبحث عن الحديث…");
    try {
      const f = await tg(env, "getFile", { file_id: media.file_id });
      if (!f.ok) throw new Error("getFile");
      const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
      const buf = await r.arrayBuffer();
      transcript = await transcribe(buf, f.result.file_path.split("/").pop() || "clip.ogg", media.mime_type || "", env);
    } catch (e) {
      console.log("transcribe error", e && e.stack || e);
      return edit(env, chat, wait, "⚠️ تعذّر سماع المقطع. جرّب مرة أخرى، أو اكتب نص الحديث، أو سجّله بصوتك 🎤.");
    }
    if (!transcript.trim()) return edit(env, chat, wait, "⚠️ لم أسمع كلاماً واضحاً في المقطع. اكتب نص الحديث أو سجّله بصوتك 🎤.");
    const out = await checkText((t ? t + "\n" : "") + transcript, env);
    return edit(env, chat, wait, formatReply(out, site, transcript));
  }

  if (!t) return send(env, chat, "أرسل نص الحديث، أو رسالة صوتية، أو فيديو 🌿");

  const onlyLink = /^\s*\S*(https?:|www\.)\S*\s*$/i.test(t);
  if (onlyLink) {
    return send(env, chat,
      "🔗 وصلني رابط فقط، ولا تسمح المنصات بسماع المقطع من رابطه.\n\n" +
      "الأسرع:\n" +
      "• احفظ الفيديو ثم أرسله لي هنا كما هو 🎬\n" +
      "• أو أعد توجيهه من واتساب مباشرة ↪️\n" +
      "• أو سجّل الحديث بصوتك 🎤\n\n" +
      "وسأرد عليك بالحكم خلال ثوانٍ.");
  }

  await tg(env, "sendChatAction", { chat_id: chat, action: "typing" });
  const out = await checkText(t, env);
  return send(env, chat, formatReply(out, site, ""));
}

function formatReply(out, site, transcript) {
  const lines = [];
  if (transcript) lines.push("🎧 سمعتُ في المقطع:\n«" + clip(transcript, 300) + "»\n");
  if (!out.items.length) {
    lines.push("❌ لم أجد في النص كلاماً منسوباً إلى النبي ﷺ يمكن البحث عنه.\nأرسل نص الحديث نفسه، أو سجّله بصوتك 🎤.");
  }
  for (const it of out.items) {
    lines.push("━━━━━━━━━━━━");
    lines.push("📌 «" + clip(it.query, 120) + "»");
    if (it.error) {
      lines.push("⚠️ تعذّر الاتصال بالموسوعة الحديثية الآن، فلم أستطع التحقق.\nأعد الإرسال بعد قليل، أو ابحث مباشرة:\nhttps://dorar.net/hadith/search?q=" + encodeURIComponent(it.query));
      continue;
    }
    if (!it.results.length) {
      lines.push("🔴 لم يُعثر عليه في الموسوعة الحديثية للدرر السنية.\nما لا يوجد في كتب الحديث لا يجوز نسبته إلى النبي ﷺ حتى يثبت.");
      continue;
    }
    it.results.slice(0, 2).forEach((r, i) => {
      lines.push((i ? "\n" : "") + BADGE[r.grade] + " " + r.text.replace(/\s+/g, " ").trim().slice(0, 350));
      const info = [];
      if (r.muhaddith) info.push("المحدث: " + r.muhaddith);
      if (r.source) info.push("المصدر: " + r.source + (r.page ? " (" + r.page + ")" : ""));
      if (r.verdict) info.push("الحكم: " + r.verdict);
      if (info.length) lines.push(info.join("\n"));
    });
  }
  lines.push("━━━━━━━━━━━━");
  lines.push("المصدر: الموسوعة الحديثية — الدرر السنية");
  lines.push("🔍 " + site);
  lines.push("إعداد: محمد الأمين المرتجي الوافي — ادعوا له 🤍");
  return lines.join("\n").slice(0, 4000);
}
const BADGE = { s: "🟢 صحيح:", h: "🔵 حسن:", d: "🟠 ضعيف:", m: "🔴 موضوع / لا أصل له:", u: "⚪️ انظر الحكم:" };

// ============================================================
//  التحقق: استخراج الأحاديث ثم البحث في الدرر
// ============================================================
async function checkText(textIn, env) {
  const queries = await extractHadiths(textIn, env);
  const items = [];
  for (const q of queries.slice(0, 3)) {
    let results = [], failed = 0, tries = 0;
    for (const sq of shorten(q)) {
      tries++;
      try { results = parseDorar((await dorarRaw(sq))?.ahadith?.result || ""); } catch (e) { failed++; results = []; console.log("dorar", e && e.message); }
      if (results.length) break;
    }
    items.push({ query: q, results, error: !results.length && failed === tries });
  }
  return { items };
}

async function dorarRaw(q, diag) {
  const r = await fetch(DORAR + encodeURIComponent(q), {
    headers: { "User-Agent": "Mozilla/5.0 (hadith-check)", "Accept": "application/json,text/plain,*/*" },
  });
  const raw = await r.text();
  if (diag) diag.push({ status: r.status, type: r.headers.get("content-type"), len: raw.length, head: raw.slice(0, 120) });
  const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
  if (!r.ok || a < 0) throw new Error("dorar status " + r.status);
  return JSON.parse(raw.slice(a, b + 1));
}

function parseDorar(html) {
  const out = [];
  const blocks = html.split(/<div class=["']hadith["'][^>]*>/).slice(1);
  for (const blk of blocks) {
    const [hPart, rest = ""] = blk.split(/<div class=["']hadith-info["'][^>]*>/);
    const text = strip(hPart).replace(/^\s*\d+\s*-\s*/, "").trim();
    const info = rest.split(/<\/div>/)[0];
    const field = name => {
      const re = new RegExp(name + "\\s*:?\\s*<\\/span>([\\s\\S]*?)(?=<span class=[\"']?info-subtitle|$)");
      const m = info.match(re); return m ? strip(m[1]).trim() : "";
    };
    const verdict = field("خلاصة حكم المحدث");
    out.push({ text, muhaddith: field("المحدث"), source: field("المصدر"), page: field("الصفحة أو الرقم"), verdict, grade: gradeOf(verdict) });
    if (out.length >= 5) break;
  }
  return out.filter(x => x.text);
}

function gradeOf(g) {
  if (/موضوع|باطل|لا أصل|كذب|مكذوب/.test(g)) return "m";
  if (/ضعيف|منكر|شاذ|لا يصح|لم يثبت|مرسل|منقطع/.test(g)) return "d";
  if (/حسن/.test(g)) return "h";
  if (/صحيح|ثابت|متفق|أخرجه البخاري|أخرجه مسلم/.test(g)) return "s";
  return "u";
}

// ---- استخراج نص الحديث ----
async function extractHadiths(t, env) {
  t = (t || "").replace(/\S*(https?:|www\.)\S*/gi, " ").trim();
  if (!t) return [];
  if (env.OPENAI_API_KEY) {
    try {
      const r = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "Authorization": "Bearer " + env.OPENAI_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gpt-4o-mini", temperature: 0, response_format: { type: "json_object" },
          messages: [
            { role: "system", content:
              "أنت تستخرج الأحاديث المنسوبة إلى النبي ﷺ من نص (قد يكون تفريغاً صوتياً فيه أخطاء). " +
              "أعد JSON بالشكل {\"hadiths\":[\"...\"]}. كل عنصر: من 5 إلى 10 كلمات متتالية مميزة من متن الحديث نفسه كما قيلت (بدون الإسناد وبدون «قال رسول الله» وبدون الصلاة على النبي)، مع تصحيح أخطاء التفريغ الواضحة فقط. " +
              "أقصى عدد 3. إذا لم يوجد كلام منسوب إلى النبي ﷺ لكن النص يشبه حديثاً متداولاً أو موعظة تُنسب للنبي، فاستخرج أبرز جملة منه. إذا لم يوجد شيء أعد {\"hadiths\":[]}." },
            { role: "user", content: t.slice(0, 6000) },
          ],
        }),
      });
      const d = await r.json();
      const arr = JSON.parse(d.choices[0].message.content).hadiths;
      if (Array.isArray(arr) && arr.length) return arr.map(x => String(x).trim()).filter(Boolean).slice(0, 3);
    } catch (e) { console.log("extract fallback", e && e.message); }
  }
  return heuristic(t);
}

function heuristic(t) {
  const clean = normAr(t);
  const out = [];
  const marker = /(قال رسول الله|قال النبي|يقول رسول الله|سمعت رسول الله|ان رسول الله|ان النبي|عن النبي|عن رسول الله|قال الرسول)/g;
  let m;
  while ((m = marker.exec(clean)) && out.length < 3) {
    const after = clean.slice(m.index + m[0].length)
      .replace(/^\s*(صلي الله عليه وسلم|عليه الصلاه والسلام|انه قال|قال|يقول)\s*/g, " ")
      .replace(/^\s*(صلي الله عليه وسلم|قال)\s*/g, " ");
    const w = after.split(" ").filter(x => x.length > 1).slice(0, 9);
    if (w.length >= 3) out.push(w.join(" "));
  }
  if (!out.length) {
    const w = clean.replace(/(بسم الله الرحمن الرحيم|السلام عليكم ورحمه الله وبركاته|السلام عليكم)/g, " ")
      .split(" ").filter(x => x.length > 1);
    const cut = w.findIndex(x => /^(انشر|انشرها|شارك|ارسل|ارسلها)$/.test(x));
    const body = cut > 2 ? w.slice(0, cut) : w;
    if (body.length >= 3) out.push(body.slice(0, 9).join(" "));
  }
  return out;
}

function shorten(q) {
  const w = normAr(q).split(" ").filter(Boolean);
  const a = [w.slice(0, 8).join(" ")];
  if (w.length > 5) a.push(w.slice(0, 5).join(" "));
  if (w.length > 6) a.push(w.slice(2, 6).join(" "));
  return [...new Set(a)].filter(x => x.split(" ").length >= 2);
}

// ============================================================
//  تحويل الصوت إلى نص
// ============================================================
async function transcribe(buf, name, type, env) {
  if (env.OPENAI_API_KEY) {
    const fd = new FormData();
    const ext = /\.(\w+)$/.test(name) ? name : name + (/video/.test(type) ? ".mp4" : ".ogg");
    fd.append("file", new Blob([buf], { type: type || "application/octet-stream" }), fix(ext));
    fd.append("model", "whisper-1");
    fd.append("language", "ar");
    fd.append("prompt", "قال رسول الله صلى الله عليه وسلم، حديث، رواه البخاري ومسلم");
    const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST", headers: { "Authorization": "Bearer " + env.OPENAI_API_KEY }, body: fd,
    });
    const d = await r.json();
    if (!r.ok) throw new Error("openai " + JSON.stringify(d).slice(0, 200));
    return d.text || "";
  }
  if (env.AI) {
    const d = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: b64(buf), language: "ar" });
    return d.text || "";
  }
  throw new Error("no transcription engine");
}
function fix(n) { // OpenAI يقبل امتدادات محددة
  return n.replace(/\.oga$/i, ".ogg").replace(/\.(mov|qt)$/i, ".mp4");
}
function b64(buf) {
  const bytes = new Uint8Array(buf); let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ============================================================
//  أدوات
// ============================================================
function normAr(x) {
  return String(x).replace(/[ً-ٰٟـ]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
    .replace(/ﷺ/g, " صلي الله عليه وسلم ").replace(/[^ء-ي\s]/g, " ").replace(/\s+/g, " ").trim();
}
function strip(h) {
  return String(h).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ");
}
function clip(s, n) { s = String(s).replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; }
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return r.json();
}
async function send(env, chat, msg) {
  const r = await tg(env, "sendMessage", { chat_id: chat, text: msg, disable_web_page_preview: true });
  return r.result && r.result.message_id;
}
async function edit(env, chat, id, msg) {
  if (!id) return send(env, chat, msg);
  const r = await tg(env, "editMessageText", { chat_id: chat, message_id: id, text: msg, disable_web_page_preview: true });
  if (!r.ok) return send(env, chat, msg);
}
function allowed(origin, env) {
  if (env.SITE_URL && new URL(env.SITE_URL).origin === origin) return true;
  const site = env.SITE_URL ? new URL(env.SITE_URL).origin : "https://mmwtashihelhadith.github.io";
  return origin === site || origin === "https://mmwtashihelhadith.github.io";
}
function corsHeaders(origin, env) {
  return {
    "Access-Control-Allow-Origin": allowed(origin, env) ? origin : "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}
function json(o, status = 200, h = {}) {
  return new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...h } });
}
function text(s, status = 200) {
  return new Response(s, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

