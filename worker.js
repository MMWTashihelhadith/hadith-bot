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
//   DB              (D1)   مكتبة كتب السنة التسعة (تُملأ تلقائياً كل دقيقة)
// ============================================================

const DORAR = "https://dorar.net/dorar_api.json?skey=";
const MAX_BYTES = 20 * 1024 * 1024;

export default {
  async scheduled(event, env, ctx) {
    if (env.DB) ctx.waitUntil(importBatch(env).catch(e => console.log("import", e && e.stack || e)));
  },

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

      // ---- مكتبة كتب السنة: حالة التجهيز ----
      if (url.pathname === "/status") {
        return json(await libStatus(env), 200, cors);
      }
      // ---- تشغيل دفعة تجهيز يدوياً ----
      if (url.pathname === "/import") {
        if (!env.WEBHOOK_SECRET || url.searchParams.get("key") !== env.WEBHOOK_SECRET) return text("❌ key", 403);
        if (!env.DB) return text("❌ لم تُربط قاعدة البيانات DB بعد.");
        return json(await importBatch(env), 200, cors);
      }
      // ---- بحث في كتب السنة (للموقع) ----
      if (url.pathname === "/books") {
        const q = (url.searchParams.get("q") || "").trim().slice(0, 200);
        if (!q || !env.DB) return json({ results: [], ready: false }, 200, cors);
        const st = await libStatus(env);
        return json({ ready: st.ready, results: await searchBooks(env, q) }, 200, cors);
      }

      // ---- بلاغ «لم أجد الحديث» من الموقع ----
      if (url.pathname === "/report" && request.method === "POST") {
        if (!allowed(origin, env)) return json({ error: "origin" }, 403, cors);
        const body = await request.json().catch(() => ({}));
        const r = await submitReport(env, String(body.text || ""), String(body.query || ""), "الموقع");
        return json(r, r.ok ? 200 : 429, cors);
      }

      // ---- ترجمة نصوص النتائج إلى الفرنسية أو الإنجليزية ----
      if (url.pathname === "/translate" && request.method === "POST") {
        if (!allowed(origin, env)) return json({ error: "origin" }, 403, cors);
        const body = await request.json().catch(() => ({}));
        const to = body.to === "fr" ? "fr" : body.to === "en" ? "en" : "";
        const texts = Array.isArray(body.texts) ? body.texts.slice(0, 12).map(x => String(x || "").slice(0, 1500)) : [];
        if (!to || !texts.length || !env.AI) return json({ out: [] }, 200, cors);
        const out = await Promise.all(texts.map(t => translateOne(env, ctx, t, to)));
        return json({ out }, 200, cors);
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
          allowed_updates: ["message", "callback_query"], drop_pending_updates: true,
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
// ===== الترجمة الآلية (Cloudflare AI) مع تخزين مؤقت =====
async function translateOne(env, ctx, text, to) {
  text = text.trim();
  if (!text || !/[\u0600-\u06FF]/.test(text)) return text;
  const h = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(to + "|" + text));
  const key = new Request("https://cache.local/tr/" + [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join(""));
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return await hit.text();
  try {
    const r = await env.AI.run("@cf/meta/m2m100-1.2b", { text, source_lang: "ar", target_lang: to });
    const out = (r && r.translated_text || "").trim();
    if (!out) return "";
    ctx.waitUntil(cache.put(key, new Response(out, { headers: { "Cache-Control": "public, max-age=2592000", "Content-Type": "text/plain; charset=utf-8" } })));
    return out;
  } catch (e) { return ""; }
}

async function handleUpdate(update, env) {
  const cq = update.callback_query;
  if (cq) {
    if (cq.data === "rep" && cq.message) {
      const qs = [...String(cq.message.text || "").matchAll(/📌 «([^»]+)»/g)].map(x => x[1]);
      const heard = (String(cq.message.text || "").match(/سمعتُ في المقطع:\n«([^»]+)»/) || [])[1] || "";
      const r = await submitReport(env, heard || qs.join(" | "), qs.join(" | "), "البوت" + (cq.from && cq.from.username ? " (@" + cq.from.username + ")" : ""));
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: r.ok ? "✅ أُرسل للمراجعة، جزاك الله خيراً" : r.msg, show_alert: !r.ok });
      if (r.ok) await tg(env, "editMessageReplyMarkup", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [[{ text: "✅ أُرسل للمراجعة", callback_data: "done" }]] } });
    } else await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
    return;
  }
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
  if (t.startsWith("/owner")) {
    if (!env.DB) return send(env, chat, "⚠️ قاعدة البيانات غير مربوطة.");
    if (t.split(/\s+/)[1] !== env.WEBHOOK_SECRET) return send(env, chat, "❌ اكتب: /owner ثم مسافة ثم كلمة السر WEBHOOK_SECRET");
    await ensureSchema(env);
    await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('owner', ?)").bind(String(chat)).run();
    return send(env, chat, "✅ تم. ستصلك هنا الأحاديث التي لم يجدها الموقع أو البوت ويرسلها الناس للمراجعة.");
  }
  if (t === "/status") {
    const st = await libStatus(env);
    return send(env, chat, st.ready ? "📚 مكتبة كتب السنة التسعة جاهزة ✅ (" + st.done + " باباً)" :
      st.db ? "📚 تجهيز مكتبة كتب السنة التسعة: " + st.done + " من " + st.total + " باباً (" + Math.round(st.done * 100 / st.total) + "%)" :
      "⚠️ قاعدة البيانات غير مربوطة بعد.");
  }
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
    return edit(env, chat, wait, formatReply(out, site, transcript), reportMarkup(out));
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
  return send(env, chat, formatReply(out, site, ""), reportMarkup(out));
}
function reportMarkup(out) {
  const miss = out.items.some(it => it.notInBooks || (!it.error && !it.results.length) || (it.source === "books" && it.results.length && !it.results[0].exact));
  return miss ? { inline_keyboard: [[{ text: "📩 لم أجد الحديث؟ أرسله للمراجعة", callback_data: "rep" }]] } : undefined;
}

function formatReply(out, site, transcript) {
  const lines = [];
  if (transcript) lines.push("🎧 سمعتُ في المقطع:\n«" + clip(transcript, 300) + "»\n");
  if (out.flags && out.flags.length) lines.push("🚩 في الرسالة علامات تحذير من الأحاديث المكذوبة: " + out.flags.join("، ") + ".\n");
  if (!out.items.length) {
    lines.push("❌ لم أجد في النص كلاماً منسوباً إلى النبي ﷺ يمكن البحث عنه.\nأرسل نص الحديث نفسه، أو سجّله بصوتك 🎤.");
  }
  for (const it of out.items) {
    lines.push("━━━━━━━━━━━━");
    lines.push("📌 «" + clip(it.query, 120) + "»");
    const dorarLink = "https://dorar.net/hadith/search?q=" + encodeURIComponent(it.query);
    if (it.error) {
      lines.push("⚠️ تعذّر الاتصال بالموسوعة الحديثية الآن، فلم أستطع التحقق." +
        (it.preparing ? "\n📚 مكتبة البوت من كتب السنة ما زالت قيد التجهيز." : "") +
        "\nأعد الإرسال بعد قليل، أو ابحث مباشرة:\n" + dorarLink);
      continue;
    }
    if (it.source === "books") {
      if (it.notInBooks) {
        lines.push("🟠 لم أجده في كتب السنة التسعة.\nهذا وحده لا يكفي للحكم عليه، فبعض الأحاديث في كتب أخرى.\nلا تنشره حتى تتحقق من الموسوعة الحديثية:\n" + dorarLink);
        continue;
      }
      const exact = it.results[0].exact;
      if (exact) lines.push("📚 من كتب السنة التسعة:");
      else lines.push("🟠 لم أجد هذا النص بلفظه في كتب السنة التسعة.\nأقرب حديث وجدته (ليس هو نفس النص):\n⚠️ أي زيادة في رسالتك غير موجودة في الحديث أدناه لا تثبت به، فلا تنشرها.");
      it.results.slice(0, exact ? 2 : 1).forEach((r, i) => {
        lines.push((i ? "\n" : "") + BADGE[r.grade] + " «" + r.text.replace(/\s+/g, " ").trim().slice(0, 350) + "»");
        lines.push("المصدر: " + BOOKS_AR[r.book] + " — رقم " + r.num);
        if (r.gradeText) lines.push("الحكم: " + r.gradeText);
      });
      lines.push("للتوسع: " + dorarLink);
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
  const usedBooks = out.items.some(it => it.source === "books");
  const usedDorar = out.items.some(it => it.source === "dorar");
  lines.push(usedBooks && !usedDorar ? "المصدر: كتب السنة التسعة، مع أحكام الألباني وغيره" : "المصدر: الموسوعة الحديثية — الدرر السنية");
  lines.push("ℹ️ هذه أداة تحذير وإرشاد، وليست فتوى: ما ثبت فانشره، وما لم تجده فتوقف عنه، وما اشتبه عليك فاسأل أهل العلم:\nhttps://www.islamweb.net/ar/fatwa/");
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
  let blocked = false;
  const st = env.DB ? await libStatus(env).catch(() => ({ ready: false })) : { ready: false };
  for (const q of queries.slice(0, 3)) {
    let results = [], failed = 0, tries = 0;
    if (!blocked) for (const sq of shorten(q)) {
      tries++;
      try { results = parseDorar((await dorarRaw(sq))?.ahadith?.result || ""); }
      catch (e) { failed++; results = []; console.log("dorar", e && e.message); if (/40[0-9]|429/.test(String(e && e.message))) { blocked = true; break; } }
      if (results.length) break;
    }
    const dorarFailed = blocked || (tries > 0 && failed === tries);
    if (results.length) { items.push({ query: q, source: "dorar", results }); continue; }
    if (!dorarFailed) { items.push({ query: q, source: "dorar", results: [] }); continue; }
    if (st.ready) {
      let books = [];
      try { books = await searchBooks(env, q); } catch (e) { console.log("books", e && e.message); }
      items.push({ query: q, source: "books", results: books, notInBooks: !books.length });
      continue;
    }
    items.push({ query: q, results: [], error: true, preparing: !!env.DB });
  }
  const flags = [];
  const tn = nk(textIn);
  if (/انشر|شارك|ارسلها|ارسل ه|لا تجعلها تقف/.test(tn)) flags.push("طلب «انشرها» أو «أرسلها»");
  if (/(من )?لم ي(نشر|رسل)|اثم|عليه ذنب/.test(tn)) flags.push("تهديد من لا ينشر");
  if (/الف (قصر|حسنه|شهيد|حجه|عمره)|سبعين الف/.test(tn)) flags.push("أجر مبالغ فيه");
  if (/ستسمع خبر|خلال \S+ (ايام|ساعات)/.test(tn)) flags.push("وعد بنتيجة سريعة");
  return { items, flags };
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
  if (/صحيح لغيره/.test(g)) return "s";
  if (/حسن لغيره|يتقوى|فيتقوى|يرتقي|بشواهده|بمجموع طرقه/.test(g)) return "h";
  if (/رجاله ثقات|رجاله رجال الصحيح|رجاله موثقون/.test(g) && !/ضعيف جدا|منكر/.test(g)) return "u";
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
//  مكتبة كتب السنة التسعة (قاعدة D1 مع بحث نصي FTS5)
//  المصدر: مشروع hadith-api المفتوح (fawazahmed0) — نصوص بلا تشكيل
// ============================================================
const PLAN = { bukhari: 98, muslim: 57, abudawud: 44, tirmidhi: 50, nasai: 52, ibnmajah: 38, malik: 62, nawawi: 2, qudsi: 2 };
const PLAN_TOTAL = Object.values(PLAN).reduce((a, b) => a + b, 0);
const BOOKS_AR = { bukhari: "صحيح البخاري", muslim: "صحيح مسلم", abudawud: "سنن أبي داود", tirmidhi: "جامع الترمذي", nasai: "سنن النسائي", ibnmajah: "سنن ابن ماجه", malik: "موطأ مالك", nawawi: "الأربعون النووية", qudsi: "الأحاديث القدسية" };
const GRADER_AR = { "Al-Albani": "الألباني", "Zubair Ali Zai": "زبير علي زئي", "Shuaib Al Arnaut": "شعيب الأرناؤوط", "Muhammad Muhyi Al-Din Abdul Hamid": "محيي الدين عبد الحميد", "Ahmad Muhammad Shakir": "أحمد شاكر", "Bashar Awad Maarouf": "بشار عواد معروف", "Abu Ghuddah": "أبو غدة", "Muhammad Fouad Abd al-Baqi": "محمد فؤاد عبد الباقي", "Salim al-Hilali": "سليم الهلالي" };
const GRADE_PHRASES = [
  [/Sahih\s*-\s*Agreed Upon|Isnaad Sahih Agreed Upon/i, "صحيح، متفق عليه"], [/Sahih\s*-\s*Bukhari And Muslim/i, "صحيح، رواه الشيخان"],
  [/^Sahih Muslim$/i, "صحيح، رواه مسلم"], [/^Sahih Bukhari$/i, "صحيح، رواه البخاري"],
  [/Very Daif Isnaad/i, "إسناده ضعيف جداً"], [/Very Daif/i, "ضعيف جداً"], [/Daif Isnaad|Isnaad Daif|Sanad Daif/i, "إسناده ضعيف"],
  [/Isnaad Sahih|Sahih Isnaad/i, "إسناده صحيح"], [/Isnaad Hasan|Hasan Isnaad/i, "إسناده حسن"], [/Hasan Sahih/i, "حسن صحيح"],
  [/Sahih Lighairihi/i, "صحيح لغيره"], [/Hasan Lighairihi/i, "حسن لغيره"], [/Sahih Mutawatir/i, "صحيح متواتر"],
];
const GRADE_WORDS = { Sahih: "صحيح", Hasan: "حسن", Daif: "ضعيف", Mawdu: "موضوع", Batil: "باطل", Munkar: "منكر", Shadh: "شاذ", Mauquf: "موقوف", Muquf: "موقوف", Maqtu: "مقطوع", Mursal: "مرسل", Isnaad: "إسناده", Matn: "متنه", Hadith: "", Malool: "معلول" };
function gradeAr(g) {
  for (const [re, ar] of GRADE_PHRASES) if (re.test(g)) {
    const rest = g.replace(re, "").replace(/[^A-Za-z]+/g, " ").trim();
    return (ar + " " + rest.split(" ").map(w => GRADE_WORDS[w] ?? "").join(" ")).trim();
  }
  if (/\(\d/.test(g)) return /Muslim|Bukhari/.test(g) ? "صحيح، أصله في الصحيحين" : g;
  const t = g.replace(/[^A-Za-z]+/g, " ").trim().split(" ").map(w => GRADE_WORDS[w] ?? w).join(" ").trim();
  return t || g;
}
function gradeKeyEn(g) {
  if (/Mawdu|Maudu|Batil|fabricat/i.test(g)) return "m";
  if (/Daif|Munkar|Shadh|Malool/i.test(g)) return "d";
  if (/Hasan/i.test(g)) return "h";
  if (/Sahih/i.test(g)) return "s";
  return "u";
}
function nk(x) { // تطبيع موحّد للنص المخزَّن ولنص البحث
  return String(x).replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ؤ/g, "و").replace(/ئ/g, "ي")
    .replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/[^\u0621-\u064A\s]/g, " ").replace(/\s+/g, " ").trim();
}
function rowOf(b, h) {
  let key = "u", gt = "";
  if (b === "bukhari" || b === "muslim") key = "s";
  else if (h.grades && h.grades.length) {
    const gs = h.grades.filter(x => x && x.grade && x.grade.trim() !== "-");
    const alb = gs.find(x => /albani/i.test(x.name)) || gs[0];
    if (alb) key = gradeKeyEn(alb.grade);
    const pick = [alb, ...gs.filter(x => x !== alb)].filter(Boolean).slice(0, 2);
    gt = pick.map(x => (GRADER_AR[x.name] || x.name) + ": " + gradeAr(x.grade)).join(" — ");
  }
  const full = String(h.text || "");
  const q = full.indexOf('"');
  let matn = q >= 0 && q < full.length - 30 ? full.slice(q + 1) : full;
  matn = matn.replace(/["\s]+$/, "").slice(0, 600);
  return { k: nk(full), t: matn, b, n: h.hadithnumber, g: key + "|" + gt };
}
const lit = v => typeof v === "number" ? String(v | 0) : "'" + String(v).replace(/'/g, "''") + "'";

async function ensureSchema(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE VIRTUAL TABLE IF NOT EXISTS h USING fts5(k, t UNINDEXED, b UNINDEXED, n UNINDEXED, g UNINDEXED, tokenize='unicode61', columnsize=0)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS prog (b TEXT, s INTEGER, PRIMARY KEY (b, s))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)"),
  ]);
}
async function libStatus(env) {
  if (!env.DB) return { db: false, ready: false, done: 0, total: PLAN_TOTAL };
  try {
    const f = await env.DB.prepare("SELECT v FROM meta WHERE k = 'ready'").first();
    if (f && f.v === "1") return { db: true, ready: true, done: PLAN_TOTAL, total: PLAN_TOTAL };
    const c = await env.DB.prepare("SELECT count(*) AS c FROM prog").first();
    return { db: true, ready: false, done: c ? c.c : 0, total: PLAN_TOTAL };
  } catch (e) { return { db: true, ready: false, done: 0, total: PLAN_TOTAL }; }
}
async function fetchSection(b, s) {
  const f = "editions/ara-" + b + "1/sections/" + s + ".min.json";
  const urls = ["https://cdn.jsdelivr.net/gh/fawazahmed0/hadith-api@1/" + f, "https://fastly.jsdelivr.net/gh/fawazahmed0/hadith-api@1/" + f, "https://raw.githubusercontent.com/fawazahmed0/hadith-api/1/" + f];
  let last = "";
  for (const u of urls) {
    try { const r = await fetch(u); if (r.ok) return await r.json(); last = "status " + r.status; } catch (e) { last = String(e.message || e); }
  }
  throw new Error("section " + b + "/" + s + ": " + last);
}
async function importBatch(env, maxSections = 6, maxChars = 700000) {
  await ensureSchema(env);
  const ready = await env.DB.prepare("SELECT v FROM meta WHERE k = 'ready'").first();
  if (ready && ready.v === "1") return { ready: true, done: PLAN_TOTAL, total: PLAN_TOTAL };
  const doneRows = (await env.DB.prepare("SELECT b || ':' || s AS x FROM prog").all()).results || [];
  const done = new Set(doneRows.map(r => r.x));
  let sections = 0, chars = 0, added = 0;
  const errors = [];
  outer: for (const b of Object.keys(PLAN)) for (let s = 0; s < PLAN[b]; s++) {
    if (done.has(b + ":" + s)) continue;
    if (sections >= maxSections || chars >= maxChars) break outer;
    let data;
    try { data = await fetchSection(b, s); } catch (e) { errors.push(String(e.message || e)); sections++; continue; }
    const rows = (data.hadiths || []).filter(h => h && h.text).map(h => rowOf(b, h));
    const stmts = [];
    let buf = [], size = 0;
    const flush = () => { if (buf.length) stmts.push(env.DB.prepare("INSERT INTO h (k, t, b, n, g) VALUES " + buf.join(","))); buf = []; size = 0; };
    for (const r of rows) {
      const v = "(" + [lit(r.k), lit(r.t), lit(r.b), lit(r.n), lit(r.g)].join(",") + ")";
      if (size + v.length > 38000) flush();
      buf.push(v); size += v.length; chars += v.length;
    }
    flush();
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO prog (b, s) VALUES (?, ?)").bind(b, s));
    await env.DB.batch(stmts);
    done.add(b + ":" + s); sections++; added += rows.length;
  }
  if (done.size >= PLAN_TOTAL) await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('ready', '1')").run();
  return { ready: done.size >= PLAN_TOTAL, done: done.size, total: PLAN_TOTAL, added, errors };
}
const STOP = new Set("ما من في علي الي عن ان انه الا كل يوم الله قال يقول هو هي له لها لهم لا او ثم قد كان فيه فيها عليه عليها به بها ذلك هذا هذه التي الذي اذا اذ لم لن مع حتي بين وما ومن وفي ولا فان وان صلي وسلم رسول النبي".split(" "));
async function searchBooks(env, q) {
  const w = nk(q).split(" ").filter(x => x.length > 1).slice(0, 12);
  const distinct = [...new Set(w.filter(x => !STOP.has(x)))];
  if (w.length < 2) return [];
  const tries = [w.slice(0, 8), w.slice(0, 5), w.slice(1, 5), w.slice(2, 6), w.slice(0, 3)].filter(a => a.length >= 2);
  const seen = new Set();
  for (const ws of tries) {
    const key = ws.join(" "); if (seen.has(key)) continue; seen.add(key);
    for (const m of ['"' + key + '"', ws.map(x => '"' + x + '"').join(" ")]) {
      const r = await env.DB.prepare("SELECT k, t, b, n, g FROM h WHERE h MATCH ? ORDER BY (b = 'bukhari' OR b = 'muslim') DESC, rank LIMIT 5").bind(m).all();
      const res = (r.results || []).map(x => {
        const [gk, gt] = String(x.g).split("|");
        const kw = new Set(String(x.k).split(" "));
        const base = distinct.length ? distinct : w;
        const cov = base.filter(y => kw.has(y)).length / base.length;
        return { text: x.t, book: x.b, num: x.n, grade: gk || "u", gradeText: gt || "", exact: cov >= 0.85, cov };
      }).filter(x => x.cov >= 0.75).sort((a, c) => c.cov - a.cov).filter((x, i, arr) => arr.findIndex(y => y.book === x.book && y.num === x.num) === i);
      if (res.length) return res;
    }
  }
  return [];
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
  return String(x).replace(/[ً-ٰٟـ]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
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
async function send(env, chat, msg, markup) {
  const body = { chat_id: chat, text: msg, disable_web_page_preview: true };
  if (markup) body.reply_markup = markup;
  const r = await tg(env, "sendMessage", body);
  return r.result && r.result.message_id;
}
async function edit(env, chat, id, msg, markup) {
  if (!id) return send(env, chat, msg, markup);
  const body = { chat_id: chat, message_id: id, text: msg, disable_web_page_preview: true };
  if (markup) body.reply_markup = markup;
  const r = await tg(env, "editMessageText", body);
  if (!r.ok) return send(env, chat, msg, markup);
}
// ---- بلاغات «لم أجد الحديث» تصل إلى صاحب البوت ----
async function submitReport(env, text, query, from) {
  text = String(text).replace(/\s+/g, " ").trim().slice(0, 1500);
  query = String(query).replace(/\s+/g, " ").trim().slice(0, 300);
  if (!text && !query) return { ok: false, msg: "لا يوجد نص" };
  if (!env.DB || !env.BOT_TOKEN) return { ok: false, msg: "الخدمة غير مهيأة" };
  await ensureSchema(env);
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS reports (k TEXT PRIMARY KEY, t TEXT, q TEXT, src TEXT, n INTEGER, ts INTEGER)").run();
  const owner = await env.DB.prepare("SELECT v FROM meta WHERE k = 'owner'").first();
  if (!owner) return { ok: false, msg: "لم يُفعَّل استقبال البلاغات بعد" };
  const day = Math.floor(Date.now() / 86400000) * 86400000;
  const c = await env.DB.prepare("SELECT count(*) AS c FROM reports WHERE ts >= ?").bind(day).first();
  if (c && c.c >= 60) return { ok: false, msg: "وصلنا الحد اليومي للبلاغات، حاول غداً" };
  const key = nk(query || text).slice(0, 120);
  const old = await env.DB.prepare("SELECT n FROM reports WHERE k = ?").bind(key).first();
  if (old) {
    await env.DB.prepare("UPDATE reports SET n = n + 1 WHERE k = ?").bind(key).run();
    return { ok: true, dup: true };
  }
  await env.DB.prepare("INSERT INTO reports (k, t, q, src, n, ts) VALUES (?, ?, ?, ?, 1, ?)").bind(key, text, query, from, Date.now()).run();
  await tg(env, "sendMessage", { chat_id: owner.v, disable_web_page_preview: true, text:
    "📩 بلاغ جديد: حديث لم يُعثر عليه\nالمصدر: " + from +
    (query ? "\n\n🔎 كلمات البحث:\n«" + query + "»" : "") +
    (text && text !== query ? "\n\n📝 النص كاملاً:\n«" + text + "»" : "") +
    "\n\nللمراجعة:\nhttps://dorar.net/hadith/search?q=" + encodeURIComponent(query || text.slice(0, 80)) });
  return { ok: true };
}
function allowed(origin, env) {
  if (env.SITE_URL && new URL(env.SITE_URL).origin === origin) return true;
  const site = env.SITE_URL ? new URL(env.SITE_URL).origin : "https://mmwtashihelhadith.github.io";
  return origin === site || ["https://mmwtashihelhadith.github.io", "https://mmwhadithmr.com", "https://www.mmwhadithmr.com"].includes(origin);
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

