// End-to-end check of the built bot against local mocks of LINE, Gemini/Vertex, Google Calendar,
// Sheets and Telegram. No real service is called and every key here is fake.
// Run after `next build`:  node tests/e2e/run.mjs [--vertex] [--telegram]   (or `npm run test:e2e`)
// Uses ports 3456 (bot) and 3457 (mocks).
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const projectDir = join(here, "../..");
const SECRET = "test-secret";
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const events = new Map();
let hoursCsv = "";
// รูปตารางคุณหมอทุกเดือน (แท็บ doctor_schedule) ส่งตามคำตอบวันคุณหมอเข้าและวันที่คลินิกปิด
let doctorCsv = "";
let lastListQuery = "";
let nextId = 1;
const pushes = [];
const replies = [];
// TG=1: admin notices go to the Telegram mock instead of the LINE group
const TG = process.argv.includes("--telegram");
const VERTEX = process.argv.includes("--vertex");
// the bot under test must only see the fake settings below, never real ones from the shell
for (const key of ["VERTEX_PROJECT_ID", "VERTEX_LOCATION", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_WEBHOOK_SECRET",
  "PATIENTS_SHEET_TAB", "DOCTOR_SCHEDULE_CSV_URL", "ADMIN_GROUP_ID"]) delete process.env[key];
if (VERTEX) process.env.VERTEX_PROJECT_ID = "test-project";
const tgCalls = [];
let tgDown = false;
let patientReads = 0;
let patientsDown = false;
const linkedMenus = new Map();
let lastPatientRanges = [];
let calendarFails = false;
let hideBusyOnce = false;
let insertRival = null;
let createdClock = Date.now();
// จัดฟัน: self-pay only; ครอบฟัน + สะพานฟัน share a group (one button, then a sub-card); ครอบฟัน has a booking note
let servicesCsv = [
  "service,duration_minutes,active,needs_doctor,accepts_rights,group,booking_note,min_days_ahead,service_en,group_en,booking_note_en",
  "ขูดหินปูน,15,TRUE,FALSE,,,,,Scaling,,",
  "รักษาราก,60,,,,,",
  "จัดฟัน,30,TRUE,FALSE,FALSE,,",
  "ครอบฟัน,60,TRUE,FALSE,FALSE,ครอบฟัน / ทำฟันปลอม,ทันตแพทย์จะตรวจประเมินก่อนทำครอบฟันนะคะ,,Crown,Crowns & dentures,The dentist will examine you first.",
  "สะพานฟัน,60,TRUE,FALSE,FALSE,ครอบฟัน / ทำฟันปลอม,,,Bridge,Crowns & dentures,",
  "ฟอกสีฟัน ZOOM,60,TRUE,FALSE,FALSE,,มัดจำ 5000 บาท,7",
  "ผ่าฟันคุด,30,TRUE,FALSE,ประกันสังคม,,,,Wisdom tooth surgery,,",
  "ปิดอยู่,15,FALSE,,,,,",
].join("\n") + "\n";
// settings tab unreachable until the extra suite checks the cold-start fallback
let settingsDown = true;
let settingsCsv = "key,value\nbot_enabled,TRUE\nbot_mode,live\n";
// fake prices; the second and third rows check verbatim multi-line answers and tap buttons
// the details row also has an English answer (answer_en) with a Type "..." button
const faqCsv = "category,question,answer,active,answer_en\nเวลา,เปิดกี่โมง,เปิด 10:00-19:00 น.,TRUE\n" +
  "ราคา,จัดฟันราคาเท่าไหร่ / จัดฟันกี่บาท / braces,\"จัดฟันเริ่มต้น 1,111 บาทค่ะ\nหากสนใจรายละเอียด พิมพ์คำว่า “ขอรายละเอียดการจัดฟัน” ได้เลยค่ะ\",TRUE\n" +
  "ราคา,ขอรายละเอียดการจัดฟัน,\"🦷 โปร A\n* เดือน 1: 1,111\n* เดือน 2–11: 222\",TRUE,\"🦷 Promo A\n• Month 1: 1,111\n📅 Book a consultation Type \"\"จองคิว\"\"\"\n" +
  "เวลา,สงกรานต์เปิดไหม / ปีใหม่เปิดไหม,[นโยบายวันหยุดนักขัตฤกษ์],TRUE\n";
// Gemini mock: question -> classification, or "500" / "maxtokens" / "badjson"
const plan = new Map();
let geminiCalls = 0;
let lastGeminiBody = null;
let lastGeminiPath = "";
let lastGeminiAuth = "";
let lastGeminiKey = "";
let lastDoctorQuery = "";
const cls = (intent, extra = {}) => ({ intent, confidence: "high", found_in_faq: false, reply: "", multiple_patients: false, ...extra });

const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const live = () => [...events.values()].filter((e) => e.status !== "cancelled");
const dt = (e) => e.start?.dateTime ?? `${e.start?.date}T00:00:00+07:00`;
const dtEnd = (e) => e.end?.dateTime ?? `${e.end?.date}T23:59:00+07:00`;

const mock = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const url = new URL(req.url, "http://x");
  const p = url.pathname;

  if (p === "/services") return res.end(servicesCsv);
  if (p === "/faq") return res.end(faqCsv);
  if (p === "/settings") { if (settingsDown) return json(res, 500, {}); return res.end(settingsCsv); }
  if (p.includes(":generateContent")) {
    geminiCalls++;
    lastGeminiBody = JSON.parse(body);
    lastGeminiPath = p;
    lastGeminiAuth = req.headers.authorization ?? "";
    lastGeminiKey = req.headers["x-goog-api-key"] ?? "";
    const userText = lastGeminiBody.contents?.[0]?.parts?.[0]?.text ?? "";
    const question = userText.split("<question>\n")[1]?.split("\n</question>")[0] ?? "";
    const step = plan.get(question) ?? cls("other");
    if (step === "500") return json(res, 500, { error: { code: 500, message: "boom", status: "INTERNAL" } });
    if (step === "503") return json(res, 503, { error: { code: 503, message: "high demand", status: "UNAVAILABLE" } });
    if (step?.once503 && !step.done) { step.done = true; return json(res, 503, { error: { code: 503, message: "high demand", status: "UNAVAILABLE" } }); }
    if (step?.once503) return json(res, 200, { candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(step.once503) }] }, finishReason: "STOP" }], usageMetadata: {} });
    const finishReason = step === "maxtokens" ? "MAX_TOKENS" : "STOP";
    const out = step === "badjson" ? "{not json" : step === "maxtokens" ? "" : JSON.stringify(step);
    return json(res, 200, { candidates: [{ content: { role: "model", parts: [{ text: out }] }, finishReason }], usageMetadata: { thoughtsTokenCount: 5, candidatesTokenCount: 7 } });
  }
  if (p === "/v2/bot/message/quota") return json(res, 200, { type: "limited", value: 300 });
  if (p === "/v2/bot/message/quota/consumption") return json(res, 200, { totalUsage: 250 });
  if (p === "/hours") return res.end(hoursCsv);
  if (p === "/doctor") return res.end(doctorCsv);
  if (p === "/menu") return res.end("icon,title,subtitle,question,active,title_en,subtitle_en\n😁,จัดฟัน,จัดฟันโลหะ · จัดฟันใส,จัดฟันราคาเท่าไหร่,TRUE,Braces,Metal · Clear\n🔩,รากฟันเทียม,,รากฟันเทียม,TRUE,,\n✨,ปิดอยู่,,ซ่อน,FALSE,,\n");
  if (p === "/token") return json(res, 200, { access_token: "tok", expires_in: 3600, token_type: "Bearer" });

  if (p.startsWith("/calendar/") || p.startsWith("/token")) {
    if (calendarFails) return json(res, 500, { error: { message: "boom" } });
  }
  if (p === "/calendar/v3/freeBusy") {
    const parsed = JSON.parse(body);
    if (hideBusyOnce) { hideBusyOnce = false; return json(res, 200, { calendars: { [parsed.items[0].id]: { busy: [] } } }); }
    const busy = live().filter((e) => e.transparency !== "transparent")
      .map((e) => ({ start: new Date(e.start.dateTime).toISOString(), end: new Date(e.end.dateTime).toISOString() }));
    return json(res, 200, { calendars: { [parsed.items[0].id]: { busy } } });
  }
  const m = p.match(/^\/calendar\/v3\/calendars\/[^/]+\/events(?:\/(.+))?$/);
  if (m) {
    const id = m[1] && decodeURIComponent(m[1]);
    if (req.method === "POST") {
      const ev = { ...JSON.parse(body), id: `ev${nextId++}`, created: new Date(createdClock += 1000).toISOString() };
      events.set(ev.id, ev);
      if (insertRival) {
        const rival = { id: `rival${nextId++}`, status: "confirmed", start: ev.start, end: ev.end, created: new Date(createdClock - 500).toISOString() };
        events.set(rival.id, rival);
        insertRival = null;
      }
      return json(res, 200, ev);
    }
    if (req.method === "GET" && id) return events.get(id) ? json(res, 200, events.get(id)) : json(res, 404, { error: {} });
    if (req.method === "GET") {
      const qtext = url.searchParams.get("q");
      if (qtext) lastDoctorQuery = url.search;
      else lastListQuery = url.search;
      // Google rejects RFC3339 hour 24
      if (/T24:/.test(url.searchParams.get("timeMin") ?? "") || /T24:/.test(url.searchParams.get("timeMax") ?? "")) return json(res, 400, { error: { message: "Bad Request" } });
      const prop = url.searchParams.get("privateExtendedProperty");
      const min = url.searchParams.get("timeMin");
      const max = url.searchParams.get("timeMax");
      const items = live().filter((e) => {
        if (prop) { const [k, v] = prop.split("="); if (e.extendedProperties?.private?.[k] !== v) return false; }
        if (qtext && !(e.summary ?? "").includes(qtext)) return false;
        if (min && Date.parse(dtEnd(e)) <= Date.parse(min)) return false;
        if (max && Date.parse(dt(e)) >= Date.parse(max)) return false;
        return true;
      });
      return json(res, 200, { items });
    }
    if (req.method === "PATCH") {
      const patch = JSON.parse(body), cur = events.get(id);
      if (patch.extendedProperties) {
        const merged = { ...cur.extendedProperties.private, ...patch.extendedProperties.private };
        for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
        patch.extendedProperties = { private: merged };
      }
      events.set(id, { ...cur, ...patch });
      return json(res, 200, events.get(id));
    }
    if (req.method === "DELETE") { events.get(id).status = "cancelled"; res.writeHead(204); return res.end(); }
  }
  // patient sheet with one tab per month; the bot must read them all
  if (p === "/v4/spreadsheets/psheet") {
    if (patientsDown) return json(res, 403, { error: { code: 403, message: "The caller does not have permission" } });
    return json(res, 200, { sheets: ["ตุลาคม 2569", "พฤศจิกายน 2569", "สรุป"].map((title) => ({ properties: { title } })) });
  }
  if (p === "/v4/spreadsheets/psheet/values:batchGet") {
    patientReads++;
    lastPatientRanges = url.searchParams.getAll("ranges");
    return json(res, 200, { valueRanges: [
      { values: [["No", "DN", "Name", "Phone NO.", "Status"], ["1", "680001", "คนไข้ ตุลา", "081-000-0001", ""]] },
      { values: [["คนไข้จัดฟัน พ.ย."], ["No", "DN", "Name", "Phone NO.", "Status"], ["1", "680099", "ทดสอบ ดีเอ็น", "087-000-0001", "active"]] },
      { values: [["ยอดรวม", "12"]] },
    ] });
  }
  // Telegram mock: record as admin pushes in the same shape the LINE checks read
  const tg = p.match(/^\/bottgtok\/(\w+)$/);
  if (tg) {
    const b = JSON.parse(body);
    tgCalls.push({ method: tg[1], body: b });
    if (tgDown) return json(res, 429, { ok: false, description: "Too Many Requests" });
    if (tg[1] === "sendMessage") {
      const buttons = b.reply_markup?.inline_keyboard?.[0];
      const msg = buttons
        ? { type: "flex", text: b.text, contents: { footer: { contents: buttons.map((x) => ({ action: { data: x.callback_data } })) } } }
        : { type: "text", text: b.text };
      pushes.push({ to: "Cadmin", tg: b, messages: [msg] });
    }
    if (tg[1] === "sendPhoto") pushes.push({ to: "Cadmin", tg: b, messages: [{ type: "image", originalContentUrl: b.photo }] });
    return json(res, 200, { ok: true, result: { message_id: 1 } });
  }
  if (p.includes("/v2/bot/profile/")) return json(res, 200, { displayName: "คุณทดสอบ", userId: "x" });
  // Rich Menu: the TH menu is everyone's default, EN is linked per user when they switch
  if (p === "/v2/bot/richmenu/list") {
    return json(res, 200, { richmenus: [{ richMenuId: "rm-th", name: "The H Smile TH" }, { richMenuId: "rm-en", name: "The H Smile EN" }] });
  }
  const userMenu = p.match(/^\/v2\/bot\/user\/([^/]+)\/richmenu(?:\/([^/]+))?$/);
  if (userMenu && userMenu[1] !== "all") {
    const [, menuUser, menuId] = userMenu;
    if (req.method === "GET") return linkedMenus.has(menuUser) ? json(res, 200, { richMenuId: linkedMenus.get(menuUser) }) : json(res, 404, { message: "the user has no richmenu" });
    if (req.method === "POST") { linkedMenus.set(menuUser, menuId); return json(res, 200, {}); }
    if (req.method === "DELETE") { linkedMenus.delete(menuUser); return json(res, 200, {}); }
  }
  if (p.includes("/v2/bot/message/push")) { pushes.push(JSON.parse(body)); return json(res, 200, {}); }
  if (p.includes("/v2/bot/message/reply")) { replies.push(JSON.parse(body)); return json(res, 200, {}); }
  res.writeHead(404); res.end();
});
await new Promise((r) => mock.listen(3457, "127.0.0.1", r));

let logs = "";
const server = spawn(process.execPath, [join(projectDir, "node_modules/next/dist/bin/next"), "start", "-p", "3456"], {
  cwd: projectDir,
  env: {
    ...process.env,
    NODE_OPTIONS: `--require ${JSON.stringify(join(here, "preload.cjs"))}`,
    LINE_CHANNEL_SECRET: SECRET, LINE_CHANNEL_ACCESS_TOKEN: "t", GEMINI_API_KEY: "k", CRON_SECRET: "cron-test",
    SHEET_CSV_URL: "http://127.0.0.1:3457/faq", ADMIN_GROUP_ID: "Cadmin", SETTINGS_CSV_URL: "http://127.0.0.1:3457/settings",
    GOOGLE_SERVICE_ACCOUNT_EMAIL: "bot@test.iam.gserviceaccount.com",
    GOOGLE_PRIVATE_KEY: privateKey.replace(/\n/g, "\\n"),
    GOOGLE_CALENDAR_ID: "clinic@group.calendar.google.com",
    SERVICES_CSV_URL: "http://127.0.0.1:3457/services",
    HOURS_CSV_URL: "http://127.0.0.1:3457/hours",
    SERVICE_MENU_CSV_URL: "http://127.0.0.1:3457/menu",
    DOCTOR_SCHEDULE_CSV_URL: "http://127.0.0.1:3457/doctor",
    PATIENTS_SHEET_ID: "psheet",
    ...(TG ? { TELEGRAM_BOT_TOKEN: "tgtok", TELEGRAM_CHAT_ID: "-100", TELEGRAM_WEBHOOK_SECRET: "tgsec" } : {}),
  },
});
server.stdout.on("data", (d) => (logs += d));
server.stderr.on("data", (d) => (logs += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60 && !logs.includes("Ready"); i++) await sleep(500);

async function send(event) {
  const body = JSON.stringify({ destination: "x", events: [event] });
  const n = replies.length;
  const res = await fetch("http://127.0.0.1:3456/api/line-webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-line-signature": createHmac("sha256", SECRET).update(body).digest("base64") },
    body,
  });
  const msg = replies.length > n ? replies.at(-1).messages[0] : null;
  // booking steps are Flex cards whose altText is the exact step text; expose it as .text for the checks
  return { status: res.status, msg: msg?.type === "flex" ? { ...msg, text: msg.altText } : msg };
}
// big card buttons must match the quick reply buttons one for one
// ปุ่มแบบกล่อง (ชื่อยาวขึ้นบรรทัดใหม่ได้) ใช้ข้อความในกล่องเป็นป้าย
const actionsOf = (c) => c.type === "button" ? [c.action]
  : c.type === "box" ? (c.action ? [{ ...c.action, label: c.contents?.[0]?.text ?? c.action.label }] : c.contents.flatMap(actionsOf)) : [];
const cardActions = (m) => (m?.contents?.footer?.contents ?? []).flatMap(actionsOf);
const user = (u) => ({ type: "user", userId: u });
const text = (t, u = "Usecret1") => send({ type: "message", replyToken: "t", source: user(u), message: { type: "text", id: "1", text: t } });
const pb = (data, source = user("Usecret1")) => send({ type: "postback", replyToken: "t", source, postback: { data } });
// booking steps are card buttons only; FAQ and doctor answers still use quick reply
const items = (m) => m?.quickReply ? m.quickReply.items.map((i) => i.action) : cardActions(m);

let failed = 0;
const check = (name, pass, extra = "") => {
  if (!pass) failed++;
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${extra ? "  -> " + extra : ""}`);
};
const admin = { type: "group", groupId: "Cadmin", userId: "Uadmin" };
const tgUpdate = (update, secret = "tgsec") => fetch("http://127.0.0.1:3456/api/telegram-webhook", {
  method: "POST",
  headers: { "content-type": "application/json", ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}) },
  body: JSON.stringify(update),
});
const tgTap = (data, chatId = -100) => tgUpdate({
  callback_query: { id: "cb1", data, from: { first_name: "หมอ" }, message: { message_id: 7, chat: { id: chatId, type: "supergroup" } } },
});
// admin taps confirm/reject: LINE group postback, or Telegram button
const adminPb = async (data) => {
  if (!TG) return pb(data, admin);
  const n = pushes.length;
  await tgTap(data);
  return { status: 200, msg: pushes.slice(n).filter((p) => p.to === "Cadmin").at(-1)?.messages[0] ?? null };
};
const custPushes = () => pushes.filter((p) => p.to !== "Cadmin");
const lastCust = () => custPushes().at(-1);
// red alert: LINE mentions everyone, Telegram sends plain text
const isAlert = (m) => TG ? m?.type === "text" && m.text.startsWith("🔴 ด่วน") : m?.type === "textV2";

const OFFSET_MS = 7 * 3600e3;
const dayFromNow = (n) => new Date(Date.now() + OFFSET_MS + n * 86400e3).toISOString().slice(0, 10);
const weekdayOf = (d) => new Date(`${d}T00:00:00Z`).getUTCDay();
const find = (pred) => { for (let i = 2; i <= 14; i++) { const d = dayFromNow(i); if (pred(d, i)) return d; } };
const wed = find((d) => weekdayOf(d) === 3);
const closedTue = find((d) => weekdayOf(d) === 2);
const target = find((d) => weekdayOf(d) === 5);
const days = ["จันทร์", "อังคาร", "พฤหัสบดี", "ศุกร์", "เสาร์", "อาทิตย์"];
hoursCsv = "day,open,close\n" + days.flatMap((d) => [`${d},10:00,12:00`, `${d},13:00,19:00`]).join("\n") +
  `\n${wed},10:00,12:00\n${closedTue},,\n`;
doctorCsv = "month,image_url\n" + [...new Set([0, 20, 40, 60].map((i) => dayFromNow(i).slice(0, 7)))]
  .map((month) => `${month},https://img.test/${month}.png`).join("\n") + "\n";

const seed = (date, hhmm, min, extra = {}) => {
  const start = `${date}T${hhmm}:00+07:00`;
  const ev = { id: `seed${nextId++}`, status: "confirmed", summary: "SEED-PRIVATE-TITLE", created: new Date(0).toISOString(),
    start: { dateTime: start }, end: { dateTime: new Date(Date.parse(start) + min * 60000).toISOString() }, ...extra };
  events.set(ev.id, ev); return ev;
};

let r = await text("อยากจองคิวค่ะ");
let acts = items(r.msg);
check("booking text -> services, group as one button, other last", acts.map((a) => a.label).join() === "ขูดหินปูน,รักษาราก,จัดฟัน,ครอบฟัน / ทำฟันปลอม,ฟอกสีฟัน ZOOM,ผ่าฟันคุด,บริการอื่น ๆ / ติดต่อแอดมิน" && acts.at(-1).type === "message" && acts.at(-1).text === "ขอแอดมิน (นัดบริการอื่น)", acts.map((a) => a.label).join(","));
const sameButtons = (m) => m?.type === "flex" && !m.quickReply && cardActions(m).length > 0;
check("services card: big buttons only, no quick reply", sameButtons(r.msg) && cardActions(r.msg).length === 7);
check("no urgent button on the service card (owner removed it)", !acts.some((a) => a.text === "มีอาการปวด / บวม / ครอบฟันหลุด"));
{
  const before = pushes.length;
  const other = await text(acts.at(-1).text, "Uother");
  const notice = pushes.slice(before).at(-1)?.messages[0];
  check("other service button -> handoff card + admin sees why", other.msg?.altText && other.msg.type === "flex" && JSON.stringify(notice ?? "").includes("ขอแอดมิน (นัดบริการอื่น)"), JSON.stringify(notice).slice(0, 160));
  const beforeUrgent = pushes.length;
  const g0 = geminiCalls;
  const urgent = await text("มีอาการปวด / บวม / ครอบฟันหลุด", "Uurgent");
  const urgentNotice = JSON.stringify(pushes.slice(beforeUrgent).at(-1)?.messages[0] ?? "");
  check("urgent button -> handoff card + admin told to call back, no booking, no Gemini", urgent.msg?.type === "flex" && urgentNotice.includes("อาการเร่งด่วน (ปวด / บวม / ครอบฟันหลุด) โปรดติดต่อกลับโดยเร็ว") && geminiCalls === g0 && !live().some((e) => e.extendedProperties?.private?.lineUserId === "Uurgent"), urgentNotice.slice(0, 200));
}
// group button -> sub-card of that group only, with a way back; picking a service continues as usual
{
  let g = await pb(acts.find((a) => a.label === "ครอบฟัน / ทำฟันปลอม").data, user("Ugroup"));
  check("group -> its services + back", g.msg?.text === "ครอบฟัน / ทำฟันปลอม\nสนใจรับบริการประเภทใดคะ กรุณาเลือกบริการที่ต้องการ หากไม่แน่ใจสามารถให้ทันตแพทย์ตรวจประเมินก่อนได้ค่ะ 🦷" && items(g.msg).map((a) => a.label).join() === "ครอบฟัน,สะพานฟัน,‹ บริการอื่น", `${g.msg?.text} | ${items(g.msg).map((a) => a.label).join()}`);
  const back = await pb(items(g.msg).at(-1).data, user("Ugroup"));
  check("‹ บริการอื่น -> service card again", back.msg?.text?.startsWith("ต้องการนัดบริการใดคะ"), back.msg?.text);
  g = await pb(items(g.msg)[0].data, user("Ugroup"));
  check("group service -> dates, no self-pay note", g.msg?.text === "ต้องการนัดวันไหนคะ", g.msg?.text);
}
// "นัด" / "จองคิว" + exact service or group name (FAQ buttons send these): straight in, no Gemini
{
  const g0 = geminiCalls;
  let n = await text("นัดรักษาราก", "Unamed");
  check("นัด + service name -> dates of that service, no Gemini", n.msg?.text === "ต้องการนัดวันไหนคะ" && items(n.msg).every((a) => a.label === "วันถัดไป ›" || new URLSearchParams(a.data).get("s") === "รักษาราก") && geminiCalls === g0, n.msg?.text);
  n = await text("จองคิว ครอบฟัน / ทำฟันปลอม", "Unamed");
  check("จองคิว + group name -> that group's card", n.msg?.text?.startsWith("ครอบฟัน / ทำฟันปลอม\n") && geminiCalls === g0, n.msg?.text);
  // min_days_ahead: ZOOM whitening only from 7 days out, told why, and no way around it with an early slot
  n = await text("นัดฟอกสีฟัน ZOOM", "Uzoom");
  const zoomDays = items(n.msg).filter((a) => a.label !== "วันถัดไป ›").map((a) => new URLSearchParams(a.data).get("d"));
  check("min_days_ahead -> note + no date before day 7", n.msg?.text === "บริการฟอกสีฟัน ZOOMต้องจองล่วงหน้าอย่างน้อย 7 วันค่ะ\nต้องการนัดวันไหนคะ" && zoomDays.length > 0 && zoomDays.every((d) => d >= dayFromNow(7)), `${n.msg?.text} | ${zoomDays[0]}`);
  const early = [2, 3, 4, 5, 6].map((i) => dayFromNow(i)).find((d) => weekdayOf(d) !== 3 && d !== closedTue);
  n = await pb(`a=slot&s=ฟอกสีฟัน ZOOM&d=${early}&p=pm&t=${14 * 60}`, user("Uzoom"));
  check("min_days_ahead -> early slot postback holds nothing", !live().some((e) => e.extendedProperties?.private?.lineUserId === "Uzoom") && n.msg?.text?.includes("คิวเต็มแล้วค่ะ"), n.msg?.text);
}

// self-pay only service: told at once, rights never asked, right fixed to ชำระเอง on every button
r = await pb(acts.find((a) => a.label === "จัดฟัน").data);
check("self-pay service -> date question only (owner removed the note)", r.msg?.text === "ต้องการนัดวันไหนคะ" && items(r.msg).every((a) => new URLSearchParams(a.data).get("r") === "self"), r.msg?.text);
// a card from the old flow still in the chat: lands in the new order, gold dropped
r = await pb("a=visit&s=จัดฟัน&r=gold&v=old");
check("old visit card + self-pay -> dates, no gold", r.msg?.text === "ต้องการนัดวันไหนคะ" && items(r.msg).every((a) => !a.data.includes("r=gold")), r.msg?.text);
// some rights only: ผ่าฟันคุด takes Social Security (its own conditions) but not the Gold Card (owner, 2026-12)
r = await pb("a=svc&s=ผ่าฟันคุด&r=gold");
check("sso-only service -> note, gold dropped", r.msg?.text === "บริการผ่าฟันคุดใช้สิทธิประกันสังคมได้ตามเงื่อนไขของประกันสังคมค่ะ ใช้สิทธิบัตรทองไม่ได้นะคะ\nต้องการนัดวันไหนคะ" && items(r.msg).every((a) => !a.data.includes("r=gold")), r.msg?.text);
r = await pb(`a=slot&s=ผ่าฟันคุด&r=gold&d=${target}&p=am&t=${10 * 60}`, user("Uwisdom"));
check("sso-only service -> rights card without Gold Card", r.msg?.text?.endsWith("ใช้สิทธิการรักษาแบบไหนคะ") && items(r.msg).map((a) => a.label).join() === "ประกันสังคม,ชำระเอง", `${r.msg?.text} | ${items(r.msg).map((a) => a.label).join()}`);
{
  const wisdom = live().find((e) => e.extendedProperties?.private?.lineUserId === "Uwisdom");
  r = await pb(`a=hr&e=${wisdom.id}&r=gold`, user("Uwisdom"));
  check("sso-only service -> replayed Gold Card tap ignored", !events.get(wisdom.id).extendedProperties.private.right && r.msg?.text?.endsWith("ใช้สิทธิการรักษาแบบไหนคะ"), r.msg?.text);
  r = await text("บัตรทอง", "Uwisdom");
  check("sso-only service -> typed บัตรทอง ignored", !events.get(wisdom.id).extendedProperties.private.right, r.msg?.text);
  r = await text("ประกันสังคม", "Uwisdom");
  check("sso-only service -> typed ประกันสังคม saved", events.get(wisdom.id).extendedProperties.private.right === "sso", r.msg?.text);
  await text("ยกเลิก", "Uwisdom");
}
// new order: service -> date -> period -> time; rights and visit come after the hold
r = await pb(acts[0].data); acts = items(r.msg);
check("service -> date card first", r.msg?.text === "ต้องการนัดวันไหนคะ" && acts.every((a) => !/[?&][rv]=/.test(`?${a.data}`)), r.msg?.text);
check("postback data within LINE limit", acts.every((a) => a.data.length <= 300), acts[0].data);
check("date buttons <= 13, labels <= 20", acts.length > 0 && acts.length <= 13 && acts.every((a) => a.label.length <= 20), acts.map((a) => a.label).join(" | "));
check("date card: 2 per row, no quick reply", sameButtons(r.msg) && r.msg.contents.footer.contents.every((row) => row.type === "box" && row.contents.length === 2), JSON.stringify(r.msg?.contents?.footer?.contents?.[0]));
check("date card: main buttons teal", r.msg.contents.footer.contents[0].contents[0].color === "#269E94");
check("date card: next page button is grey", cardActions(r.msg).length === 13 && r.msg.contents.footer.contents.at(-1).contents.find((b) => b.type === "button" && b.action.label === "วันถัดไป ›")?.style === "secondary");// 30 days do not fit in one quick reply: last button pages forward
const pageOne = acts.slice(0, -1).map((a) => new URLSearchParams(a.data).get("d"));
check("first date page ends with วันถัดไป", acts.length === 13 && acts.at(-1).label === "วันถัดไป ›", acts.at(-1)?.label);
let page = items((await pb(acts.at(-1).data)).msg);
const pageTwo = [];
while (page.length) {
  const more = page.at(-1).label === "วันถัดไป ›";
  pageTwo.push(...(more ? page.slice(0, -1) : page).map((a) => new URLSearchParams(a.data).get("d")));
  if (!more) break;
  page = items((await pb(page.at(-1).data)).msg);
}
check("next page continues after page one", pageTwo.length > 0 && pageTwo[0] > pageOne.at(-1) && !pageTwo.some((d) => pageOne.includes(d)), `${pageOne.at(-1)} -> ${pageTwo[0]}`);
check("dates reach 30 days ahead, not beyond", pageTwo.at(-1) <= dayFromNow(30) && pageTwo.at(-1) >= dayFromNow(28), pageTwo.at(-1));
const dates = [...pageOne, ...pageTwo];
check("special Wednesday offered", dates.includes(wed), wed);
check("normal Wednesday not offered", !dates.some((d) => weekdayOf(d) === 3 && d !== wed));
check("special closed day not offered", !dates.includes(closedTue), closedTue);

const q = (o) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join("&");
// customers who said their coverage up front carry it (r) and skip the rights card later
const b15 = { s: "ขูดหินปูน", r: "gold" };
const b60 = { s: "รักษาราก", r: "sso" };

r = await pb(q({ a: "date", ...b15, d: wed }));
check("special day has morning only", items(r.msg).map((a) => a.label).join() === "ช่วงเช้า,เลือกวันอื่น");
r = await pb(q({ a: "date", ...b15, d: target })); acts = items(r.msg);
check("period buttons", acts.map((a) => a.label).join() === "ช่วงเช้า,ช่วงบ่าย,ช่วงเย็น,เลือกวันอื่น");
r = await pb(acts[0].data); acts = items(r.msg);
check("period -> 2 earliest times + ดูเวลาอื่น", r.msg?.text?.startsWith("ช่วงเช้าวัน") && r.msg.text.endsWith("ยังมีคิวว่างค่ะ\nแนะนำ 2 เวลานี้ค่ะ หากไม่สะดวก กดดูเวลาอื่นได้เลยนะคะ") && acts.map((a) => a.label).join() === "10:00,10:15,ดูเวลาอื่น,เลือกช่วงอื่น", `${r.msg?.text} | ${acts.map((a) => a.label).join()}`);
check("ดูเวลาอื่น is grey", r.msg?.contents?.footer?.contents?.at(-1)?.contents?.[0]?.style === "secondary");
r = await pb(acts.find((a) => a.label === "ดูเวลาอื่น").data); acts = items(r.msg);
check("ดูเวลาอื่น -> every free time", r.msg?.text === "ต้องการเวลาไหนคะ" && acts.map((a) => a.label).join() === "10:00,10:15,10:30,10:45,11:00,11:15,11:30,11:45,เลือกช่วงอื่น", acts.map((a) => a.label).join());
// seen live: a customer saw only 2 morning times and typed "แล้วช่วงเย็นล่ะ"; the cards must offer the way back
r = await pb(acts.find((a) => a.label === "เลือกช่วงอื่น").data);
check("เลือกช่วงอื่น -> periods of the same day", r.msg?.text?.endsWith(" สะดวกช่วงไหนคะ") && items(r.msg).every((a) => a.label === "เลือกวันอื่น" || new URLSearchParams(a.data).get("d") === target), r.msg?.text);
r = await pb(items(r.msg).find((a) => a.label === "เลือกวันอื่น").data);
check("เลือกวันอื่น -> date card", r.msg?.text === "ต้องการนัดวันไหนคะ" && items(r.msg).length > 1, r.msg?.text);
r = await pb(q({ a: "times", ...b60, d: target, p: "am" }));
check("60 min must end before lunch", items(r.msg).map((a) => a.label).join() === "10:00,10:15,10:30,10:45,11:00,เลือกช่วงอื่น", items(r.msg).map((a) => a.label).join());
r = await pb(q({ a: "times", ...b15, d: target, p: "eve" }));
check("15 min can start 18:45, within 13 buttons", items(r.msg).at(-2).label === "18:45" && items(r.msg).at(-1).label === "เลือกช่วงอื่น" && items(r.msg).length <= 13, String(items(r.msg).length));

// capacity from existing appointments
seed(target, "13:00", 15); seed(target, "13:15", 15);
seed(target, "14:00", 15);
seed(target, "15:00", 15, { transparency: "transparent" }); seed(target, "15:00", 15, { transparency: "transparent" });
events.set("allday", { id: "allday", status: "confirmed", start: { date: target }, end: { date: target } });
r = await pb(q({ a: "times", ...b15, d: target, p: "pm" }));
let labels = items(r.msg).map((a) => a.label);
check("occupied times are not offered", !labels.includes("13:00") && !labels.includes("13:15") && !labels.includes("14:00"), labels.join(","));
check("afternoon within 13 buttons", items(r.msg).length <= 13, String(items(r.msg).length));
check("next free quarter offered after an appointment", labels.includes("14:15"));
check("free (transparent) events ignored", labels.includes("15:00"));
r = await pb(q({ a: "times", ...b60, d: target, p: "pm" }));
labels = items(r.msg).map((a) => a.label);
check("60 min blocked if any part overlaps", !labels.includes("13:00") && !labels.includes("13:30") && labels.includes("14:15"), labels.join(","));
check("list asks for enough rows and no titles", lastListQuery.includes("maxResults=2500") && !decodeURIComponent(lastListQuery).includes("summary"), decodeURIComponent(lastListQuery).slice(0, 110));

// hold -> details -> admin
const slot = (o, t) => q({ a: "slot", ...o, d: target, p: "pm", t: String(t) });
r = await pb(slot({ s: "ขูดหินปูน" }, 14 * 60 + 15));
check("slot -> queue held, then rights", /^กันคิววัน.+ เวลา 14:15 น\. ไว้ให้แล้วค่ะ\nใช้สิทธิการรักษาแบบไหนคะ$/.test(r.msg?.text ?? "") && items(r.msg).map((a) => a.label).join() === "สปสช (สิทธิบัตรทอง),ประกันสังคม,ชำระเอง", r.msg?.text);
let ev = [...events.values()].find((e) => e.extendedProperties?.private?.lineUserId === "Usecret1");
check("request is gray + tentative at time", ev.status === "tentative" && ev.colorId === "8" && ev.start.dateTime === `${target}T14:15:00+07:00`);
check("hold has correct end", Date.parse(ev.end.dateTime) - Date.parse(ev.start.dateTime) === 900000);
const rightBtn = items(r.msg)[0];
check("rights buttons point at the held queue only", rightBtn.data === `a=hr&e=${ev.id}&r=gold`, rightBtn.data);
r = await pb(rightBtn.data, user("Ustranger"));
check("someone else's rights tap -> no change", r.msg?.text?.startsWith("คิวที่กันไว้หมดเวลาแล้วค่ะ") && !events.get(ev.id).extendedProperties.private.right, r.msg?.text);
r = await pb(rightBtn.data);
check("rights -> asks name + phone", r.msg?.text?.includes("ชื่อ–นามสกุล + เบอร์โทรศัพท์") && r.msg.text.startsWith("รายละเอียดการนัดหมาย") && events.get(ev.id).extendedProperties.private.right === "gold", r.msg?.text);
const pushBefore = pushes.length;

r = await text("ราคาเท่าไหร่");
check("no phone -> asks again", r.msg?.text?.includes("รบกวนพิมพ์") && pushes.length === pushBefore);
r = await text("เบอร์ 0811111111");
check("phone only -> asks only the name", r.msg?.text === "ขอชื่อ–นามสกุลของผู้เข้ารับการรักษาด้วยค่ะ" && events.get(ev.id).extendedProperties.private.phone === "0811111111", r.msg?.text);
r = await text("สมชาย ใจดี");
check("name in its own message -> confirm card, no visit question", r.msg?.text?.includes("\nจองในนาม คุณสมชาย ใจดี\nเบอร์โทรศัพท์ 08X-XXX-1111\nใช่ไหมคะ") && pushes.length === pushBefore, r.msg?.text);
check("confirm card: date has Buddhist year", /^รายละเอียดการนัดหมาย\n📅 วัน\S+ที่ \d{1,2} \S+ 25\d\d\n🕒 เวลา 14:15 น\./.test(r.msg?.text ?? ""), r.msg?.text);
check("confirm card: one primary button + 3 grey", sameButtons(r.msg) && items(r.msg).map((a) => a.label).join() === "ใช่ ยืนยันข้อมูล,แก้ไขข้อมูล,จองให้บุคคลอื่น,ยกเลิกการจอง" && r.msg.contents.footer.contents.map((b) => b.style).join() === "primary,secondary,secondary,secondary", items(r.msg).map((a) => a.label).join());
const staleConfirm = items(r.msg)[0].data;
r = await pb(items(r.msg)[1].data);
check("edit -> asks which part", r.msg?.text === "ต้องการแก้ไขข้อมูลส่วนไหนคะ" && items(r.msg).map((a) => a.label).join() === "ชื่อ–นามสกุล,เบอร์โทรศัพท์", r.msg?.text);
r = await pb(items(r.msg)[1].data);
check("edit phone -> asks only the phone", r.msg?.text === "ขอเบอร์โทรศัพท์ใหม่สำหรับติดต่อนัดครั้งนี้ค่ะ", r.msg?.text);
r = await text("081-234-5678 หรือ 0899999999");
check("two phones -> asks which one", r.msg?.text === "ต้องการใช้เบอร์ไหนสำหรับติดต่อนัดหมายคะ" && items(r.msg).map((a) => a.label).join() === "เบอร์ลงท้าย 5678,เบอร์ลงท้าย 9999,ยกเลิกการจอง" && !JSON.stringify(r.msg.contents).includes("0899999999") && events.get(ev.id).extendedProperties.private.phone === "0811111111", r.msg?.text);
r = await pb(items(r.msg)[0].data);
check("new phone -> confirm card again, name and time kept", r.msg?.text?.includes("คุณสมชาย ใจดี\nเบอร์โทรศัพท์ 08X-XXX-5678") && events.get(ev.id).extendedProperties.private.phone === "0812345678" && events.get(ev.id).start.dateTime === `${target}T14:15:00+07:00`, r.msg?.text);
const confirmData = items(r.msg)[0].data;
r = await pb(staleConfirm);
check("old confirm card -> told details changed + latest card, nothing sent", r.msg?.text?.startsWith("ข้อมูลมีการเปลี่ยนแปลง กรุณาตรวจสอบการ์ดล่าสุดค่ะ\n") && r.msg.text.includes("08X-XXX-5678") && pushes.length === pushBefore, r.msg?.text);
r = await pb(confirmData);
check("confirm -> request received (not confirmed yet)", r.msg?.text?.startsWith("ได้รับคำขอนัดหมายแล้วค่ะ\nคุณสมชาย ใจดี • ") && /• วัน\S+ที่ \d{1,2} \S+ 25\d\d เวลา 14:15 น\.\nกรุณารอเจ้าหน้าที่ยืนยันนัดหมายอีกครั้งนะคะ$/.test(r.msg.text), r.msg?.text);
const pushAfter = pushes.length;
r = await pb(confirmData);
check("double confirm -> told already sent, admin gets one card", r.msg?.text?.startsWith("ส่งคำขอนัดหมายนี้แล้วค่ะ") && pushes.length === pushAfter, r.msg?.text);
ev = events.get(ev.id);
check("title matches clinic format", ev.summary === "[รอแอดมิน] สมชาย ใจดี 0812345678 ขูดหินปูน สปสช ไลน์ OA", ev.summary);
check("hold props cleared, patient kept for next time", ["awaitingDetailsFor", "holdUntil", "name", "phone", "dn", "editing"].every((k) => !(k in ev.extendedProperties.private)) && ev.extendedProperties.private.patientName === "สมชาย ใจดี" && ev.extendedProperties.private.patientPhone === "0812345678", JSON.stringify(ev.extendedProperties.private));
const card = pushes.at(-1);
check("admin card shows details", card.to === "Cadmin" && JSON.stringify(card.messages[0]).includes("สมชาย ใจดี 0812345678"));
const [okBtn] = card.messages[0].contents.footer.contents.map((c) => c.action.data);

r = await text("จองคิว");
check("second booking blocked", r.msg?.text?.includes("มีนัดอยู่แล้ว"), r.msg?.text);
const qr = items(r.msg).map((a) => `${a.type}:${a.text}`).join();
check("existing booking offers เลื่อนนัด / ยกเลิกนัด / จองนัดเพิ่ม", qr === "message:เลื่อนนัด,message:ยกเลิกนัด,postback:undefined" && items(r.msg)[2].label === "จองนัดเพิ่ม (ให้คนอื่น)" && items(r.msg)[2].data.startsWith("a=svcs"), qr);
const pushCount = pushes.length;
r = await text("เลื่อนนัด");
const reDates = items(r.msg);
check("tapping เลื่อนนัด -> pick a new date", r.msg?.text?.startsWith("นัดเดิมของคุณคือวัน") && reDates.length > 0 && reDates.every((a) => new URLSearchParams(a.data).get("x") === ev.id), r.msg?.text);
check("reschedule start sends nothing to admin", pushes.length === pushCount);
check("reschedule postback within LINE limit", reDates.every((a) => a.data.length <= 300));
let pc2 = pushes.length;
r = await text("ยกเลิกนัด");
const cxQr = items(r.msg);
check("ยกเลิกนัด -> asks to confirm first", r.msg?.text?.startsWith("ต้องการยกเลิกนัดวัน") && cxQr.map((a) => a.label).join() === "ยกเลิกนัด,ไม่ยกเลิก" && pushes.length === pc2, r.msg?.text);
r = await pb(cxQr[1].data);
check("customer says ไม่ยกเลิก -> nothing changes", r.msg?.text?.includes("ยังอยู่ค่ะ") && !events.get(ev.id).extendedProperties.private.cancelRequested && pushes.length === pc2, r.msg?.text);

// abandon + cancel + expiry
r = await pb(slot(b15, 15 * 60), user("Ucancel"));
const held = [...events.values()].find((e) => e.extendedProperties?.private?.lineUserId === "Ucancel");
r = await text("ยกเลิก", "Ucancel");
check("customer cancels hold", events.get(held.id).status === "cancelled" && r.msg?.text?.includes("ยกเลิก"));

r = await pb(slot(b15, 16 * 60), user("Uexpire"));
const exp = [...events.values()].find((e) => e.extendedProperties?.private?.lineUserId === "Uexpire");
r = await pb(q({ a: "times", ...b15, d: target, p: "eve" }), user("Uother"));
check("active hold counts as a queue", !items(r.msg).some((a) => a.label === "16:00"));
exp.extendedProperties.private.holdUntil = String(Date.now() - 1000);
r = await pb(q({ a: "times", ...b15, d: target, p: "eve" }), user("Uother"));
check("expired hold frees the queue", items(r.msg).some((a) => a.label === "16:00"));
check("expired hold removed from calendar", events.get(exp.id).status === "cancelled");

// race at capacity
insertRival = true;
r = await pb(slot(b15, 17 * 60), user("Urace"));
check("race loser withdraws", !live().some((e) => e.extendedProperties?.private?.lineUserId === "Urace") && r.msg?.text?.startsWith("ขออภัยค่ะ เวลาที่เลือกมีผู้จองแล้ว กรุณาเลือกเวลาใหม่ค่ะ"), r.msg?.text);

// admin
const before = JSON.stringify(events.get(ev.id));
r = await pb(okBtn);
check("confirm from customer chat ignored", r.msg === null && JSON.stringify(events.get(ev.id)) === before);
r = await pb(okBtn, { type: "group", groupId: "Cother", userId: "x" });
check("confirm from other group ignored", r.msg === null);

const cur = events.get(ev.id);
cur.summary = cur.summary.replace("[รอแอดมิน] ", "[รอแอดมิน] 690001 ");
cur.start.dateTime = `${target}T14:30:00+07:00`; cur.end.dateTime = `${target}T14:45:00+07:00`;
r = await adminPb(okBtn);
check("admin confirm -> blue + confirmed", events.get(ev.id).status === "confirmed" && events.get(ev.id).colorId === "7");
check("pending prefix removed", !events.get(ev.id).summary.includes("[รอแอดมิน]"), events.get(ev.id).summary);
check("staff HN kept", events.get(ev.id).summary.startsWith("690001 "));
{
  const m = lastCust().messages;
  const cardText = JSON.stringify(m[0]);
  check("far appointment: one confirmed card, no attend button yet", m.length === 1 && m[0].type === "flex" && !cardText.includes("a=attend"), cardText.slice(0, 160));
  check("confirmed card: teal header, patient, date, time, service", m[0].contents.header.backgroundColor === "#269E94" && cardText.includes("✅ ยืนยันนัดหมายเรียบร้อยแล้วค่ะ") && cardText.includes("คุณสมชาย ใจดี") && cardText.includes("เวลา 14:30 น.") && cardText.includes("ขูดหินปูน") && cardText.includes("แล้วพบกันที่ The H Smile ค่ะ"), cardText.slice(0, 400));
  check("confirmed card: เลื่อนนัด / ยกเลิกนัด buttons", m[0].contents.footer.contents.map((b) => b.action.text).join() === "เลื่อนนัด,ยกเลิกนัด");
  check("customer gets edited time", lastCust().to === "Usecret1" && m[0].altText.includes("14:30") && m[0].altText.startsWith("ยืนยันนัดหมายเรียบร้อยแล้วค่ะ\nคุณสมชาย ใจดี\n"), m[0].altText);
}
const n = custPushes().length;
r = await adminPb(okBtn);
check("double confirm safe", r.msg?.text?.includes("ยืนยันไปแล้ว") && custPushes().length === n);

r = await pb(slot(b15, 18 * 60), user("Ureject"));
r = await text("สมหญิง ทดสอบ 0899999999", "Ureject");
// typed coverage + details in one message: both saved, then only the visit question is left
r = await pb(slot({ s: "ขูดหินปูน" }, 18 * 60 + 15), user("Utyped"));
r = await text("ประกันสังคม สมใจ ทดสอบ 0811112222", "Utyped");
const typedEv = live().find((e) => e.extendedProperties?.private?.lineUserId === "Utyped");
check("typed coverage + details -> saved, confirm card", r.msg?.text?.includes("จองในนาม คุณสมใจ ทดสอบ") && typedEv?.extendedProperties.private.right === "sso" && typedEv.extendedProperties.private.name === "สมใจ ทดสอบ", JSON.stringify(typedEv?.extendedProperties.private));
await text("ยกเลิก", "Utyped");
// typed answer works like the button
r = await text("ใช่ค่ะ", "Ureject");
check("typed ใช่ค่ะ on confirm card -> request sent", r.msg?.text?.startsWith("ได้รับคำขอนัดหมายแล้วค่ะ\nคุณสมหญิง ทดสอบ • ") && pushes.at(-1).to === "Cadmin" && JSON.stringify(pushes.at(-1).messages[0]).includes("สมหญิง ทดสอบ 0899999999"), r.msg?.text);
const noData = pushes.at(-1).messages[0].contents.footer.contents[1].action.data;
const eid = new URLSearchParams(noData).get("e");
r = await adminPb(noData);
check("reject deletes + tells customer", events.get(eid).status === "cancelled" && lastCust().to === "Ureject" && r.msg?.text?.startsWith("❌"));
r = await adminPb(noData);
check("acting on removed event safe", r.msg?.text?.includes("ยกเลิกไปแล้ว"));

// reminders
const cron = (auth) => fetch("http://127.0.0.1:3456/api/cron/reminders", auth ? { headers: { authorization: auth } } : {});
const runCron = async () => (await cron("Bearer cron-test")).json();
check("cron without secret -> 401", (await cron()).status === 401);
check("cron wrong secret -> 401", (await cron("Bearer nope")).status === 401);
// คนไข้มาทำฟันอยู่ (นัดเริ่มไปแล้วแต่ยังไม่จบ) แล้วกดจองคิวนัดถัดไป: ต้องจองได้ ไม่ขึ้น "มีนัดอยู่แล้ว"
{
  const startedAt = Date.now() - 5 * 60000;
  events.set("inChair", { id: "inChair", status: "confirmed", colorId: "7", summary: "x", created: new Date(0).toISOString(),
    start: { dateTime: new Date(startedAt).toISOString() }, end: { dateTime: new Date(startedAt + 30 * 60000).toISOString() },
    extendedProperties: { private: { source: "line", lineUserId: "Uchair" } } });
  r = await text("จองคิว", "Uchair");
  check("appointment already started -> can book the next one", !r.msg?.text?.includes("มีนัดอยู่แล้ว") && r.msg?.altText?.startsWith("ต้องการนัดบริการใดคะ"), r.msg?.text);
  events.delete("inChair");
}

const tmr = dayFromNow(1);
const lineEv =(u, extra = {}) => seed(tmr, "10:00", 15, { summary: "x", colorId: "7", extendedProperties: { private: { source: "line", lineUserId: u } }, ...extra });
const blue = lineEv("Ublue");
lineEv("Upending", { status: "tentative", colorId: "8" });
lineEv("Upurple", { colorId: "3" });
lineEv("Ucxp", { extendedProperties: { private: { source: "line", lineUserId: "Ucxp", cancelRequested: "1" } } });
const staffOnly = seed(tmr, "11:00", 15, { colorId: "7" });
const toCustomers = () => pushes.filter((p) => p.to !== "Cadmin");
let pc = pushes.length;
let cc = toCustomers().length;
let res = await runCron();
check("reminds only admin-confirmed blue LINE bookings", res.sent === 1 && toCustomers().length === cc + 1 && toCustomers().at(-1).to === "Ublue", JSON.stringify(res));
const summaryPush = pushes.slice(pc).find((p) => p.to === "Cadmin");
const summaryText = summaryPush?.messages[0].text ?? "";
check("daily summary sent to admin after reminders", res.summary === true && summaryText.startsWith("📋 สรุปประจำวัน") && pushes.at(-1) === summaryPush, summaryText);
check("summary counts and quota warning", /นัดวันนี้: \d+ · รอแอดมินยืนยัน \(สีเทา\): \d+/.test(summaryText) && summaryText.includes("250/300 (83%)") && summaryText.includes("⚠️ โควต้าใกล้หมด"), summaryText);
check("summary has no patient titles", !summaryText.includes("SEED-PRIVATE-TITLE") && !summaryText.includes("สมชาย"));
const rem = toCustomers().at(-1).messages[0];
check("reminder has confirm + change buttons", rem.type === "flex" && rem.contents.footer.contents.length === 2);
res = await runCron();
check("reminder not sent twice", res.sent === 0 && toCustomers().length === cc + 1);
const attend = rem.contents.footer.contents[0].action.data;
r = await pb(attend, user("Ustranger"));
check("other user cannot confirm", events.get(blue.id).colorId === "7" && r.msg?.text?.includes("ไม่พบนัด"));
r = await pb(attend, user("Ublue"));
check("patient confirm -> purple", events.get(blue.id).colorId === "3" && r.msg?.text?.includes("ขอบคุณ"), r.msg?.text);
r = await pb(attend, user("Ublue"));
check("double patient confirm safe", events.get(blue.id).colorId === "3" && r.msg?.text?.includes("ขอบคุณ"));
check("change button triggers handoff text", rem.contents.footer.contents[1].action.text === "ขอเปลี่ยนนัด");
const soon = seed(tmr, "12:00", 15, { status: "tentative", colorId: "8", summary: "[รอแอดมิน] y", extendedProperties: { private: { source: "line", lineUserId: "Usoon" } } });
cc = custPushes().length;
r = await adminPb(`a=ok&e=${soon.id}`);
check("confirm for tomorrow sends confirmed text + button in one push", custPushes().length === cc + 1 && lastCust().messages[0].altText?.startsWith("ยืนยันนัดหมายเรียบร้อยแล้วค่ะ\nวัน") && !JSON.stringify(lastCust().messages[0]).includes("ก่อนวันนัด") && !lastCust().messages[0].contents.footer && JSON.stringify(lastCust().messages[1]).includes("a=attend") && lastCust().to === "Usoon", JSON.stringify(lastCust().messages).slice(0, 200));
res = await runCron();
check("then cron does not repeat it", res.sent === 0);

// ---- customer reschedules a LINE booking themselves
const orig = events.get(ev.id);
check("original is confirmed before reschedule", orig.status === "confirmed" && orig.start.dateTime === `${target}T14:30:00+07:00`);
const pickNew = async (U) => {
  let m = (await text("ขอเปลี่ยนนัดหน่อย", U)).msg;
  const day = items(m).find((a) => new URLSearchParams(a.data).get("d") !== target);
  m = (await pb(day.data, user(U))).msg;
  m = (await pb(items(m)[0].data, user(U))).msg;
  const slotBtn = items(m)[0];
  return { day: new URLSearchParams(day.data).get("d"), slotBtn };
};
let pick = await pickNew("Usecret1");
check("time buttons keep x", new URLSearchParams(pick.slotBtn.data).get("x") === ev.id);
// someone else replaying the postback cannot move this appointment
r = await pb(pick.slotBtn.data, user("Ustranger"));
check("other user cannot reschedule", r.msg?.text?.startsWith("ไม่พบนัดเดิม") && !live().some((e) => e.extendedProperties?.private?.replaces), r.msg?.text);
pc2 = pushes.length;
r = await pb(pick.slotBtn.data);
const req = live().find((e) => e.extendedProperties?.private?.replaces === ev.id);
check("reschedule request is gray, keeps patient title", req?.status === "tentative" && req.colorId === "8" && req.summary === "[รอแอดมิน] 690001 สมชาย ใจดี 0812345678 ขูดหินปูน สปสช ไลน์ OA", req?.summary);
check("reschedule request keeps the remembered patient", req?.extendedProperties.private.patientName === "สมชาย ใจดี");
check("reschedule request needs no name step", !req?.extendedProperties.private.awaitingDetailsFor);
check("customer told original stays", r.msg?.text?.startsWith("ส่งคำขอเลื่อนนัดเป็นวัน") && r.msg.text.includes("14:30 น. ยังอยู่จนกว่าแอดมินจะยืนยัน"), r.msg?.text);
check("original untouched while pending", events.get(ev.id).status === "confirmed");
const reCard = pushes.slice(pc2).find((p) => p.to === "Cadmin")?.messages[0];
check("admin gets 🔁 card with from/to", JSON.stringify(reCard).includes("🔁 ขอเลื่อนนัด") && JSON.stringify(reCard).includes("จาก: วัน") && JSON.stringify(reCard).includes("14:30"), JSON.stringify(reCard).slice(0, 160));
r = await text("เลื่อนนัด");
check("second reschedule while pending -> told to wait", r.msg?.text?.startsWith("คุณลูกค้ามีคำขอเลื่อนนัดเป็น"), r.msg?.text);
r = await text("จองคิว");
check("new booking still blocked while pending", r.msg?.text?.includes("มีนัดอยู่แล้ว") || r.msg?.text?.includes("คำขอเลื่อนนัด"), r.msg?.text);

cc = custPushes().length;
r = await adminPb(reCard.contents.footer.contents[0].action.data);
const moved = events.get(req.id);
check("admin confirms reschedule -> new blue, old removed", moved.status === "confirmed" && moved.colorId === "7" && !moved.summary.startsWith("[รอแอดมิน]") && events.get(ev.id).status === "cancelled", JSON.stringify({ s: moved.status, c: moved.colorId, old: events.get(ev.id).status }));
check("replaces marker cleared after confirm", !("replaces" in moved.extendedProperties.private));
check("customer told new time", custPushes().length === cc + 1 && lastCust().to === "Usecret1" && (lastCust().messages[0].type === "flex" || lastCust().messages[0].text.startsWith("แอดมินยืนยันการเลื่อนนัดแล้วค่ะ")), JSON.stringify(lastCust().messages[0]).slice(0, 120));
check("admin sees reschedule result", r.msg?.text?.startsWith("✅ ยืนยันเลื่อนนัดแล้ว"), r.msg?.text);

// reject path: original stays
pick = await pickNew("Usecret1");
r = await pb(pick.slotBtn.data);
const req2 = live().find((e) => e.extendedProperties?.private?.replaces === req.id);
const reCard2 = pushes.filter((p) => p.to === "Cadmin").at(-1).messages[0];
cc = custPushes().length;
r = await adminPb(reCard2.contents.footer.contents[1].action.data);
check("admin rejects reschedule -> request removed, original kept", events.get(req2.id).status === "cancelled" && events.get(req.id).status === "confirmed");
check("customer told original stays after reject", lastCust().to === "Usecret1" && lastCust().messages[0].text.includes("ยังอยู่นะคะ"), lastCust().messages[0].text);

// ---- DN from the private patient sheet: calendar + admin only, never the customer
// fresh day so earlier tests do not hold these times; the sheet was cached by earlier bookings
const dnDay = (() => { for (let i = 15; i <= 28; i++) { const d = dayFromNow(i); if (weekdayOf(d) === 4) return d; } })();
const dnSlot = (t) => q({ a: "slot", ...b15, d: dnDay, p: "am", t: String(t) });
pc2 = pushes.length;
r = await pb(dnSlot(10 * 60), user("Udn"));
r = await text("ทดสอบ ดีเอ็น 0870000001", "Udn");
r = await text("ยืนยัน", "Udn");
const dnEv = live().find((e) => e.extendedProperties?.private?.lineUserId === "Udn");
check("matching phone + name -> DN first in title", dnEv?.summary === "[รอแอดมิน] 680099 ทดสอบ ดีเอ็น 0870000001 ขูดหินปูน สปสช ไลน์ OA", dnEv?.summary);
check("customer reply has no DN", r.msg?.text?.startsWith("ได้รับคำขอนัดหมายแล้วค่ะ\nคุณทดสอบ ดีเอ็น • ") && !JSON.stringify(replies.at(-1)).includes("680099"), r.msg?.text);
check("admin card has DN", JSON.stringify(pushes.slice(pc2).find((p) => p.to === "Cadmin")?.messages ?? "").includes("680099"));
check("DN, name, phone never logged", !logs.includes("680099") && !logs.includes("0870000001") && logs.includes('"tag":"patient_lookup","found":true,"rows":2,"phoneMatches":1'));
r = await pb(dnSlot(10 * 60 + 15), user("Udn2"));
r = await text("คนอื่น ดีเอ็น 0870000001", "Udn2");
r = await pb(items(r.msg)[0].data, user("Udn2"));
check("same phone, other name -> no DN", live().find((e) => e.extendedProperties?.private?.lineUserId === "Udn2")?.summary === "[รอแอดมิน] คนอื่น ดีเอ็น 0870000001 ขูดหินปูน สปสช ไลน์ OA");
// booking_note column: added under the usual request text for that service only
r = await pb(q({ a: "slot", s: "ครอบฟัน", d: dnDay, p: "pm", t: String(15 * 60) }), user("Unote"));
r = await text("ทดสอบ โน้ต 0822222222", "Unote");
r = await pb(items(r.msg)[0].data, user("Unote"));
check("service note appended to request text", r.msg?.text?.startsWith("ได้รับคำขอนัดหมายแล้วค่ะ\nคุณทดสอบ โน้ต • ") && r.msg.text.endsWith("กรุณารอเจ้าหน้าที่ยืนยันนัดหมายอีกครั้งนะคะ\n\nทันตแพทย์จะตรวจประเมินก่อนทำครอบฟันนะคะ"), r.msg?.text);
check("self-pay group service saved as ชำระเอง", live().find((e) => e.extendedProperties?.private?.lineUserId === "Unote")?.summary === "[รอแอดมิน] ทดสอบ โน้ต 0822222222 ครอบฟัน ชำระเอง ไลน์ OA");
check("patient sheet read once for all bookings (cached)", patientReads === 1, String(patientReads));
// ---- remembered patients (owner's booking guide v2.1): a returning LINE account books without typing,
// family members are listed, adding one never overwrites the others, a full slot keeps the details
{
  const F = "Ufam", fu = user(F);
  const mine = () => live().filter((e) => e.extendedProperties?.private?.lineUserId === F);
  const holdOf = () => mine().find((e) => e.extendedProperties.private.awaitingDetailsFor);
  const fslot = (t) => pb(q({ a: "slot", s: "ขูดหินปูน", r: "gold", d: dnDay, p: "eve", t: String(t) }), fu);
  // finished bookings move to the past so the account may book again
  const toPast = (daysAgo) => {
    for (const e of mine()) {
      if (e.extendedProperties.private.awaitingDetailsFor || Date.parse(e.start.dateTime) < Date.now()) continue;
      const s = Date.now() - daysAgo * 86400e3;
      e.start = { dateTime: new Date(s).toISOString() }; e.end = { dateTime: new Date(s + 900000).toISOString() };
    }
  };
  // the clinic confirms a request (admin taps ✅): only confirmed patients are remembered (booking guide v2.1)
  const approve = (e) => adminPb(`a=ok&e=${e.id}`);
  const sentFor = (name) => mine().find((e) => e.extendedProperties.private.patientName === name && Date.parse(e.start.dateTime) > Date.now());
  r = await fslot(16 * 60);
  check("fam: first booking -> details card", r.msg?.text?.startsWith("รายละเอียดการนัดหมาย\n📅 ") && r.msg.text.includes("กรุณาส่งข้อมูลในข้อความเดียว"), r.msg?.text);
  r = await text("แม่ ทดสอบ 0844444444", F);
  r = await pb(items(r.msg)[0].data, fu);
  check("fam: first booking sent", r.msg?.text?.startsWith("ได้รับคำขอนัดหมายแล้วค่ะ\nคุณแม่ ทดสอบ • "), r.msg?.text);
  await approve(sentFor("แม่ ทดสอบ"));
  toPast(10);

  // "จองคิวให้ลูก": even with one remembered patient, ask who first (booking guide v2.1 sections 2 and 5)
  r = await text("จองคิวให้ลูกค่ะ", F);
  check("fam: 'for my child' -> buttons carry pk=1", items(r.msg).filter((a) => a.type === "postback").every((a) => new URLSearchParams(a.data).get("pk") === "1"), items(r.msg).map((a) => a.data).join(" | "));
  r = await pb(q({ a: "slot", s: "ขูดหินปูน", r: "gold", d: dnDay, p: "eve", t: String(16 * 60), pk: "1" }), fu);
  check("fam: 'for my child' -> chooser even with one known patient", r.msg?.text?.includes("ครั้งนี้ต้องการจองให้ใครคะ") && items(r.msg).map((a) => a.label).join() === "คุณแม่ ทดสอบ,+ เพิ่มผู้เข้ารับการรักษา,ยกเลิกการจอง" && !holdOf().extendedProperties.private.name, `${r.msg?.text} | ${items(r.msg).map((a) => a.label).join()}`);
  await pb(items(r.msg).find((a) => a.label === "ยกเลิกการจอง").data, fu);

  r = await fslot(16 * 60);
  check("fam: returning account -> confirm card straight after the time, nothing to type", r.msg?.text?.includes("จองในนาม คุณแม่ ทดสอบ\nเบอร์โทรศัพท์ 08X-XXX-4444") && holdOf()?.extendedProperties.private.name === "แม่ ทดสอบ", r.msg?.text);
  r = await pb(items(r.msg).find((a) => a.label === "จองให้บุคคลอื่น").data, fu);
  check("fam: only one patient known -> book for someone else asks the new details", r.msg?.text?.startsWith("รายละเอียดการนัดหมาย\n📅 ") && !holdOf().extendedProperties.private.name, r.msg?.text);
  r = await text("ลูก ทดสอบ 0855555555", F);
  r = await pb(items(r.msg)[0].data, fu);
  check("fam: second patient sent, first one untouched", r.msg?.text?.startsWith("ได้รับคำขอนัดหมายแล้วค่ะ\nคุณลูก ทดสอบ • ") && mine().some((e) => e.extendedProperties.private.patientName === "แม่ ทดสอบ" && e.extendedProperties.private.patientPhone === "0844444444"), r.msg?.text);
  // the child's request still waits for the clinic: not remembered yet, the mother is the only known patient
  r = await fslot(16 * 60 + 15);
  check("fam: request still pending -> not remembered", r.msg?.text?.includes("จองในนาม คุณแม่ ทดสอบ") && !r.msg.text.includes("ครั้งนี้ต้องการจองให้ใครคะ"), r.msg?.text);
  await pb(items(r.msg).find((a) => a.label === "ยกเลิกการจอง").data, fu);
  await approve(sentFor("ลูก ทดสอบ"));
  toPast(5);

  r = await fslot(16 * 60 + 15);
  const pickLabels = items(r.msg).map((a) => a.label).join();
  check("fam: several patients -> asks who first, nobody preselected", r.msg?.text?.startsWith("รายละเอียดการนัดหมาย\n📅 ") && r.msg.text.includes("\nครั้งนี้ต้องการจองให้ใครคะ\n") && pickLabels === "คุณลูก ทดสอบ,คุณแม่ ทดสอบ,+ เพิ่มผู้เข้ารับการรักษา,ยกเลิกการจอง" && !holdOf().extendedProperties.private.name, `${r.msg?.text} | ${pickLabels}`);
  r = await pb(items(r.msg).find((a) => a.label === "คุณลูก ทดสอบ").data, fu);
  check("fam: pick a patient -> confirm card for them", r.msg?.text?.includes("จองในนาม คุณลูก ทดสอบ\nเบอร์โทรศัพท์ 08X-XXX-5555"), r.msg?.text);
  r = await pb(items(r.msg).find((a) => a.label === "จองให้บุคคลอื่น").data, fu);
  check("fam: book for someone else -> the other patients + add + cancel", items(r.msg).map((a) => a.label).join() === "คุณแม่ ทดสอบ,+ เพิ่มผู้เข้ารับการรักษา,ยกเลิกการจอง", items(r.msg).map((a) => a.label).join());
  r = await pb(items(r.msg)[0].data, fu);
  check("fam: pick patient -> confirm card for them", r.msg?.text?.includes("จองในนาม คุณแม่ ทดสอบ\nเบอร์โทรศัพท์ 08X-XXX-4444"), r.msg?.text);
  const confirmMom = items(r.msg)[0].data;
  check("fam: other accounts cannot use the buttons", (await pb(confirmMom, user("Ustranger"))).msg?.text?.startsWith("คิวที่กันไว้หมดเวลาแล้วค่ะ"));

  // the hold ran out and someone else took the time: choose a new time, details stay
  const pa = pushes.length;
  const firstHold = holdOf();
  firstHold.extendedProperties.private.holdUntil = String(Date.now() - 1000);
  seed(dnDay, "16:15", 15);
  r = await pb(confirmMom, fu);
  check("fam: slot taken at confirm -> owner's text + new times, nothing sent", r.msg?.text?.startsWith("ขออภัยค่ะ เวลาที่เลือกมีผู้จองแล้ว กรุณาเลือกเวลาใหม่ค่ะ\n") && items(r.msg).some((a) => new URLSearchParams(a.data).get("a") === "slot") && pushes.length === pa, r.msg?.text);
  check("fam: slot-taken line is red", r.msg?.contents?.body?.contents?.[0]?.color === "#DC2626");
  r = await pb(items(r.msg).find((a) => new URLSearchParams(a.data).get("a") === "slot").data, fu);
  check("fam: new time keeps the chosen patient, old hold removed", r.msg?.text?.includes("จองในนาม คุณแม่ ทดสอบ") && events.get(firstHold.id).status === "cancelled" && mine().filter((e) => e.extendedProperties.private.awaitingDetailsFor).length === 1, r.msg?.text);
  // typed another full name while the card shows the mother: ask, never pair the old phone with a new name
  r = await text("สมหญิง ใหม่", F);
  check("fam: other name typed -> asks correct name or another person", r.msg?.text?.startsWith("ชื่อคุณสมหญิง ใหม่ไม่ตรงกับข้อมูลเดิม (คุณแม่ ทดสอบ)") && items(r.msg).map((a) => a.label).join() === "แก้ชื่อ (คนเดิม),จองให้อีกคน,ยกเลิกการจอง" && holdOf().extendedProperties.private.name === "แม่ ทดสอบ", r.msg?.text);
  r = await pb(items(r.msg).find((a) => a.label === "จองให้อีกคน").data, fu);
  check("fam: another person -> asks a phone, old phone not reused", r.msg?.text === "ขอเบอร์โทรศัพท์สำหรับติดต่อนัดหมายด้วยค่ะ" && holdOf().extendedProperties.private.name === "สมหญิง ใหม่" && !holdOf().extendedProperties.private.phone, r.msg?.text);
  r = await text("0866000000", F);
  check("fam: new person's confirm card", r.msg?.text?.includes("จองในนาม คุณสมหญิง ใหม่\nเบอร์โทรศัพท์ 08X-XXX-0000"), r.msg?.text);
  r = await text("ลูก ทดสอบ", F);
  check("fam: typed a remembered name -> that patient with their phone", r.msg?.text?.includes("จองในนาม คุณลูก ทดสอบ\nเบอร์โทรศัพท์ 08X-XXX-5555"), r.msg?.text);
  r = await text("ลูก ทดสอบสอง", F);
  r = await pb(items(r.msg).find((a) => a.label === "แก้ชื่อ (คนเดิม)").data, fu);
  check("fam: correct the name -> same phone", r.msg?.text?.includes("จองในนาม คุณลูก ทดสอบสอง\nเบอร์โทรศัพท์ 08X-XXX-5555"), r.msg?.text);
  r = await pb(items(r.msg).find((a) => a.label === "ยกเลิกการจอง").data, fu);
  check("fam: cancel button releases the hold", r.msg?.text === "ยกเลิกการจองคิวแล้วค่ะ 🙏" && !holdOf() && pushes.length === pa, r.msg?.text);
}
// ---- one LINE account, several appointments: a mother books for her child while her own is still pending
{
  const M = "Umom", mu = user(M);
  const mslot = (t) => pb(q({ a: "slot", s: "ขูดหินปูน", r: "gold", d: dnDay, p: "eve", t: String(t) }), mu);
  r = await mslot(17 * 60);
  r = await text("แม่ มัลติ 0866666666", M);
  r = await pb(items(r.msg)[0].data, mu);
  const momEv = live().find((e) => e.extendedProperties?.private?.lineUserId === M && e.extendedProperties.private.patientName === "แม่ มัลติ");
  check("multi: mother's request sent", r.msg?.text?.startsWith("ได้รับคำขอนัดหมายแล้วค่ะ\nคุณแม่ มัลติ") && momEv, r.msg?.text);
  r = await text("จองคิว", M);
  const more = items(r.msg).find((a) => a.label === "จองนัดเพิ่ม (ให้คนอื่น)");
  check("multi: จองคิว with a booking -> can book another", r.msg?.text?.includes("มีนัดอยู่แล้ว") && more, r.msg?.text);
  r = await pb(more.data, mu);
  check("multi: จองนัดเพิ่ม -> service card", r.msg?.altText?.startsWith("ต้องการนัดบริการใดคะ") || r.msg?.text?.startsWith("ต้องการนัดบริการใดคะ"), r.msg?.altText ?? r.msg?.text);
  r = await mslot(17 * 60 + 15);
  check("multi: second hold does not default to the mother who already has one", r.msg?.text?.startsWith("รายละเอียดการนัดหมาย\n📅 ") && r.msg.text.includes("กรุณาส่งข้อมูลในข้อความเดียว"), r.msg?.text);
  const pm = pushes.length;
  r = await text("แม่ มัลติ 0866666666", M);
  r = await pb(items(r.msg)[0].data, mu);
  check("multi: same patient twice -> told, nothing sent", r.msg?.text?.startsWith("คุณแม่ มัลติ มีนัดอยู่แล้ววัน") && items(r.msg).map((a) => a.label).join() === "จองให้บุคคลอื่น,ยกเลิกการจอง" && pushes.length === pm, r.msg?.text);
  r = await pb(items(r.msg)[0].data, mu);
  r = await text("ลูก มัลติ 0877777777", M);
  r = await pb(items(r.msg)[0].data, mu);
  const kidEv = live().find((e) => e.extendedProperties?.private?.lineUserId === M && e.extendedProperties.private.patientName === "ลูก มัลติ");
  check("multi: child's request sent, mother's kept", r.msg?.text?.startsWith("ได้รับคำขอนัดหมายแล้วค่ะ\nคุณลูก มัลติ") && kidEv && events.get(momEv.id).status !== "cancelled", r.msg?.text);
  r = await text("เลื่อนนัด", M);
  const rsBtns = items(r.msg);
  check("multi: เลื่อนนัด -> pick which appointment", r.msg?.text === "ต้องการเลื่อนนัดไหนคะ" && rsBtns.length === 2 && rsBtns[0].label.includes("คุณแม่ มัลติ") && rsBtns[1].label.includes("คุณลูก มัลติ"), `${r.msg?.text} | ${rsBtns.map((a) => a.label).join()}`);
  r = await pb(rsBtns[1].data, mu);
  check("multi: picked child's appointment -> new dates for it", r.msg?.text?.startsWith("นัดเดิมของคุณคือวัน") && items(r.msg).filter((a) => a.data).every((a) => new URLSearchParams(a.data).get("x") === kidEv.id), r.msg?.text);
  check("multi: another account cannot pick", (await pb(rsBtns[1].data, user("Ustranger"))).msg?.text?.startsWith("ไม่พบนัดนี้"));
  r = await text("ยกเลิกนัด", M);
  const cqBtns = items(r.msg);
  check("multi: ยกเลิกนัด -> pick which appointment", r.msg?.text === "ต้องการยกเลิกนัดไหนคะ" && cqBtns.length === 2, r.msg?.text);
  r = await pb(cqBtns[1].data, mu);
  check("multi: picked child's appointment -> asks to confirm that one", r.msg?.text?.startsWith("ต้องการยกเลิกนัดวัน") && items(r.msg)[0].data === `a=cancel&e=${kidEv.id}`, r.msg?.text);
}
// ---- seen live: a queue held but not finished (no name yet), then the customer taps another time,
// เลื่อนนัด or ยกเลิกนัด. The unfinished hold must not count as a booking or be sent to admin.
{
  const ofUser = (u) => live().filter((e) => e.extendedProperties?.private?.lineUserId === u);
  const hslot = (t) => pb(q({ a: "slot", s: "ขูดหินปูน", r: "gold", d: dnDay, p: "am", t: String(t) }), user("Uhold"));
  r = await hslot(10 * 60 + 30);
  const firstHold = ofUser("Uhold")[0];
  r = await hslot(10 * 60 + 45);
  check("hold then another time -> hold moves, no 'มีนัดอยู่แล้ว'", ofUser("Uhold").length === 1 && ofUser("Uhold")[0].start.dateTime === `${dnDay}T10:45:00+07:00` && events.get(firstHold.id).status === "cancelled" && r.msg?.text?.startsWith("รายละเอียดการนัดหมาย"), r.msg?.text);
  const pcH = pushes.length;
  r = await text("เลื่อนนัด", "Uhold");
  check("hold then เลื่อนนัด -> hold released, new date card, no admin", /^ยกเลิกคิววัน.+ ที่ยังจองไม่เสร็จให้แล้วค่ะ เลือกวันใหม่ได้เลยนะคะ\nต้องการนัดวันไหนคะ$/.test(r.msg?.text ?? "") && ofUser("Uhold").length === 0 && pushes.length === pcH, r.msg?.text);
  r = await hslot(10 * 60 + 30);
  r = await text("ยกเลิกนัด", "Uhold");
  check("hold then ยกเลิกนัด -> hold released at once, no admin", /^ยกเลิกคิววัน.+ ที่ยังจองไม่เสร็จให้แล้วค่ะ 🙏$/.test(r.msg?.text ?? "") && ofUser("Uhold").length === 0 && pushes.length === pcH, r.msg?.text);

  // a booking whose service was renamed or turned off in the Sheet can still be rescheduled
  const gone = seed(dnDay, "11:30", 30, { summary: "ทดสอบ เลิกแล้ว 0855555555 บริการเลิกแล้ว", colorId: "7", extendedProperties: { private: { source: "line", lineUserId: "Ugone", service: "บริการเลิกแล้ว", right: "self", visit: "old" } } });
  r = await text("เลื่อนนัด", "Ugone");
  const goneDates = items(r.msg).filter((a) => a.label !== "วันถัดไป ›");
  check("retired service -> reschedule still offered", r.msg?.text?.startsWith("นัดเดิมของคุณคือวัน") && goneDates.length > 0 && goneDates.every((a) => new URLSearchParams(a.data).get("x") === gone.id), r.msg?.text);
  r = await pb(goneDates.at(-1).data, user("Ugone"));
  r = await pb(items(r.msg).find((a) => a.label.startsWith("ช่วง")).data, user("Ugone"));
  r = await pb(items(r.msg).find((a) => /^\d\d:\d\d$/.test(a.label)).data, user("Ugone"));
  const goneReq = live().find((e) => e.extendedProperties?.private?.replaces === gone.id);
  check("retired service reschedule -> request keeps the original length", goneReq && Date.parse(goneReq.end.dateTime) - Date.parse(goneReq.start.dateTime) === 30 * 60000 && r.msg?.text?.startsWith("ส่งคำขอเลื่อนนัดเป็น"), r.msg?.text);
}
// ---- English: the customer switches with the Rich Menu bar; LINE keeps the per-user menu, buttons carry l=en
{
  const E = "Uen";
  const enUser = user(E);
  r = await text("English", E);
  check("en: switch -> English reply + EN menu linked", r.msg?.text === "Switched to English 😊 How can we help you?" && linkedMenus.get(E) === "rm-en", r.msg?.text);
  r = await text("Book appointment", E);
  const enSvc = items(r.msg);
  check("en: service card in English, English names from the Sheet, Thai name when service_en is blank", r.msg?.text?.startsWith("Which service would you like to book?") && enSvc.map((a) => a.label).join() === "Scaling,รักษาราก,จัดฟัน,Crowns & dentures,ฟอกสีฟัน ZOOM,Wisdom tooth surgery,Other service / talk to staff" && enSvc.filter((a) => a.type === "postback").every((a) => new URLSearchParams(a.data).get("l") === "en"), `${r.msg?.text} | ${enSvc.map((a) => a.label).join()}`);
  r = await pb(enSvc[0].data, enUser);
  check("en: date card", r.msg?.text === "Which day would you like?" && /^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}$/.test(items(r.msg)[0]?.label ?? ""), `${r.msg?.text} | ${items(r.msg)[0]?.label}`);
  r = await pb(q({ a: "date", s: "ขูดหินปูน", d: dnDay, l: "en" }), enUser);
  check("en: period card", /^What time of day suits you on [A-Z][a-z]+ \d{1,2} [A-Z][a-z]{2}\?$/.test(r.msg?.text ?? "") && items(r.msg).map((a) => a.label).join().includes("Afternoon,Evening,Another day"), `${r.msg?.text} | ${items(r.msg).map((a) => a.label).join()}`);
  r = await pb(items(r.msg).find((a) => a.label === "Afternoon").data, enUser);
  check("en: suggested times", /^We have openings on .+ \(afternoon\)\.\nHere are the 2 earliest times\. If neither suits you, tap "Other times"\.$/.test(r.msg?.text ?? ""), r.msg?.text);
  r = await pb(items(r.msg)[0].data, enUser);
  const enHold = live().find((e) => e.extendedProperties?.private?.lineUserId === E);
  check("en: hold remembers the language, asks how to pay", enHold?.extendedProperties.private.lang === "en" && /^We're holding .+ at \d\d:\d\d for you\.\nHow will you pay for this treatment\?$/.test(r.msg?.text ?? "") && items(r.msg).map((a) => a.label).join() === "Gold Card (UCS),Social Security,Self-pay", r.msg?.text);
  r = await pb(items(r.msg)[0].data, enUser);
  check("en: asks name + phone", r.msg?.text?.startsWith("Appointment details\n📅 ") && r.msg.text.includes("John Smith 0812345678") && r.msg.contents.footer.contents[0].action.text === "cancel", r.msg?.text);
  const pcEn = pushes.length;
  r = await text("John Smith +44 7700 900123", E);
  check("en: foreign phone accepted, confirm card in English", r.msg?.text?.includes("Booking for John Smith\nPhone +XXX-XXX-0123\nIs this correct?") && /\n📅 [A-Z][a-z]+ \d{1,2} [A-Z][a-z]+ 20\d\d\n/.test(r.msg.text) && items(r.msg).map((a) => a.label).join() === "Yes, confirm,Edit details,Book for someone else,Cancel booking", r.msg?.text);
  r = await pb(items(r.msg)[0].data, enUser);
  check("en: request sent in English", /^We've received your appointment request\.\nJohn Smith • [A-Z][a-z]+ \d{1,2} [A-Z][a-z]+ 20\d\d at \d\d:\d\d\nPlease wait for our staff to confirm your appointment\.$/.test(r.msg?.text ?? ""), r.msg?.text);
  const enCard = pushes.slice(pcEn).find((p) => p.to === "Cadmin")?.messages[0];
  const enCardText = JSON.stringify(enCard ?? "");
  check("en: admin card stays Thai, flagged 🇬🇧", enCardText.includes("🇬🇧") && enCardText.includes("John Smith +447700900123 ขูดหินปูน สปสช ไลน์ OA") && enCardText.includes("วัน"), enCardText.slice(0, 220));
  const ccEn = custPushes().length;
  await adminPb(enCard.contents.footer.contents[0].action.data);
  check("en: admin confirm -> customer told in English", custPushes().length === ccEn + 1 && lastCust().to === E && lastCust().messages[0].altText?.startsWith("Your appointment is confirmed.\nJohn Smith\n") && JSON.stringify(lastCust().messages[0]).includes("✅ Your appointment is confirmed"), JSON.stringify(lastCust().messages[0]).slice(0, 160));
  // an English FAQ button sends the Thai command as a postback; the answer itself is checked in extra.mjs
  // (settings are still unreadable here, so a FAQ answer would only go to the shadow preview)
  r = await pb("a=faq&l=en&q=จองคิว", enUser);
  check("en: FAQ button runs the Thai command in English", r.msg?.text?.startsWith("You already have an appointment on "), r.msg?.text);
  r = await text("ภาษาไทย", E);
  check("en: switch back -> Thai reply + EN menu unlinked", r.msg?.text === "เปลี่ยนเป็นภาษาไทยแล้วค่ะ 😊 มีอะไรให้ช่วยไหมคะ" && !linkedMenus.has(E), r.msg?.text);
  r = await text("จองคิว", E);
  check("en: after switching back, booking replies are Thai again", r.msg?.text?.startsWith("คุณลูกค้ามีนัดอยู่แล้ว"), r.msg?.text);
}
check("all month tabs read, quoted", lastPatientRanges.join("|") === "'ตุลาคม 2569'|'พฤศจิกายน 2569'|'สรุป'", lastPatientRanges.join("|"));

// ---- customer cancels a LINE booking, admin decides
const cxEv = seed(dnDay, "13:00", 15, { summary: "680500 ยกเลิก ทดสอบ 0861111111 ขูดหินปูน", colorId: "7", extendedProperties: { private: { source: "line", lineUserId: "Ucx", service: "ขูดหินปูน", right: "gold", visit: "old" } } });
r = await text("ขอยกเลิกนัดค่ะ", "Ucx");
let cxBtns = items(r.msg);
check("cancel prompt names the appointment", r.msg?.text?.includes("13:00 น.") && cxBtns.length === 2, r.msg?.text);
r = await pb(cxBtns[0].data, user("Ustranger"));
check("other user cannot cancel", r.msg?.text?.startsWith("ไม่พบนัดนี้") && !events.get(cxEv.id).extendedProperties.private.cancelRequested, r.msg?.text);
pc2 = pushes.length;
r = await pb(cxBtns[0].data, user("Ucx"));
check("cancel request -> customer told to wait", r.msg?.text === "ส่งคำขอยกเลิกนัดแล้วค่ะ แอดมินจะยืนยันให้อีกครั้งนะคะ 🙏", r.msg?.text);
check("calendar title shows [ขอยกเลิก], event kept", events.get(cxEv.id).summary === "[ขอยกเลิก] 680500 ยกเลิก ทดสอบ 0861111111 ขูดหินปูน" && events.get(cxEv.id).status === "confirmed");
const cxCard = pushes.slice(pc2).find((p) => p.to === "Cadmin")?.messages[0];
const cxCardText = JSON.stringify(cxCard);
check("admin gets 🚫 card with ยืนยันยกเลิก/ไม่ยกเลิก", cxCardText.includes("🚫 ขอยกเลิกนัด") && cxCardText.includes("680500 ยกเลิก ทดสอบ") && !cxCardText.includes("[ขอยกเลิก]") && cxCard.contents.footer.contents.map((c) => c.action.data).join() === `a=cx&e=${cxEv.id},a=ck&e=${cxEv.id}`, cxCardText.slice(0, 200));
r = await pb(cxBtns[0].data, user("Ucx"));
check("second cancel tap -> already pending", r.msg?.text?.startsWith("คุณลูกค้ามีคำขอยกเลิกนัด"), r.msg?.text);
r = await text("เลื่อนนัด", "Ucx");
check("reschedule blocked while cancel pending", r.msg?.text?.startsWith("คุณลูกค้ามีคำขอยกเลิกนัด"), r.msg?.text);

// admin: ไม่ยกเลิก -> title restored, customer not messaged
cc = custPushes().length;
r = await adminPb(`a=ck&e=${cxEv.id}`);
check("admin keeps -> title restored, flag cleared", events.get(cxEv.id).summary === "680500 ยกเลิก ทดสอบ 0861111111 ขูดหินปูน" && !("cancelRequested" in events.get(cxEv.id).extendedProperties.private));
check("admin keeps -> no message to customer", custPushes().length === cc && r.msg?.text?.startsWith("↩️ ไม่ยกเลิก"), r.msg?.text);
r = await adminPb(`a=ck&e=${cxEv.id}`);
check("stale cancel button safe", r.msg?.text?.startsWith("คำขอยกเลิกนี้ดำเนินการไปแล้วค่ะ"), r.msg?.text);

// ask again, admin confirms -> deleted + customer told
r = await text("ยกเลิกนัด", "Ucx");
r = await pb(items(r.msg)[0].data, user("Ucx"));
cc = custPushes().length;
r = await adminPb(`a=cx&e=${cxEv.id}`);
check("admin confirms cancel -> event deleted", events.get(cxEv.id).status === "cancelled" && r.msg?.text?.startsWith("🚫 ยกเลิกนัดแล้ว"), r.msg?.text);
check("customer told cancelled", custPushes().length === cc + 1 && lastCust().to === "Ucx" && lastCust().messages[0].text.includes("ยกเลิกนัด") && lastCust().messages[0].text.includes("เรียบร้อยแล้วค่ะ"), lastCust()?.messages[0].text);
r = await adminPb(`a=cx&e=${cxEv.id}`);
check("cancel confirm twice safe", r.msg?.text?.startsWith("นัดนี้ถูกลบหรือยกเลิกไปแล้วค่ะ"), r.msg?.text);

r = await text("ยกเลิกนัด", "Unobooking");
check("cancel without LINE booking -> handoff card + admin", r.msg?.type === "flex" && pushes.at(-1).messages[0].text.includes("เรื่อง: ขอยกเลิกนัด"));

r = await text("ขอเปลี่ยนนัดหน่อย", "Unobooking");
check("no LINE booking -> handoff card + admin", r.msg?.type === "flex" && pushes.at(-1).messages[0].text.includes("เรื่อง: ขอเปลี่ยนนัด"));

calendarFails = true;
pc = pushes.length;
r = await text("จองคิว", "Udown");
check("calendar down -> silent", r.status === 200 && r.msg === null);
check("calendar down -> admin told", pushes.at(-1)?.to === "Cadmin" && pushes.at(-1).messages[0].text.includes("ระบบขัดข้อง (จองคิว)"));
check("logged booking_error", logs.includes("booking_error"));
calendarFails = false;

if (TG) {
  const linePushesToGroup = () => pushes.filter((p) => p.to === "Cadmin" && !p.tg).length;
  check("telegram: no admin push goes to the LINE group", linePushesToGroup() === 0, String(linePushesToGroup()));
  const card = pushes.find((p) => p.tg?.reply_markup);
  check("telegram: booking card has ยืนยัน/ปฏิเสธ buttons", card?.tg.chat_id === "-100" && card.tg.reply_markup.inline_keyboard[0].map((b) => b.text).join() === "ยืนยัน,ปฏิเสธ");
  check("telegram: every button tap answered", tgCalls.filter((c) => c.method === "answerCallbackQuery").length >= 5);
  const reply = tgCalls.filter((c) => c.method === "sendMessage" && c.body.reply_parameters).at(-1);
  check("telegram: result replies to the card and names who tapped", reply?.body.reply_parameters.message_id === 7 && reply.body.text.endsWith("\nโดย หมอ"), reply?.body.text);

  check("telegram: no secret -> 401", (await tgUpdate({}, null)).status === 401);
  check("telegram: wrong secret -> 401", (await tgUpdate({}, "nope")).status === 401);
  const pending = seed(tmr, "13:00", 15, { status: "tentative", colorId: "8", summary: "[รอแอดมิน] z", extendedProperties: { private: { source: "line", lineUserId: "Uz" } } });
  const before = JSON.stringify(events.get(pending.id));
  const res2 = await tgTap(`a=ok&e=${pending.id}`, -999);
  check("telegram: tap from another chat ignored", res2.status === 200 && JSON.stringify(events.get(pending.id)) === before);
  await tgUpdate({ message: { chat: { id: -555, type: "group" } } });
  check("telegram: new group id logged for setup", logs.includes('"tag":"telegram_chat","chatId":-555'));

  tgDown = true;
  r = await pb(slot(b15, 16 * 60), user("Utgdown"));
  r = await text("ทดสอบ ระบบ 0811111111", "Utgdown");
  r = await text("ใช่", "Utgdown");
  check("telegram down -> booking still saved + customer told", r.msg?.text?.startsWith("ได้รับคำขอนัดหมายแล้วค่ะ\nคุณทดสอบ ระบบ • ") && live().some((e) => e.extendedProperties?.private?.lineUserId === "Utgdown"), r.msg?.text);
  check("telegram down -> logged with channel", logs.includes('"tag":"booking_notify_failed","channel":"telegram","status":429'));
  tgDown = false;
}

const extra = await import("./extra.mjs");
await extra.run({ text, pb, send, items, check, q, events, pushes, replies, plan, cls, seed, user, admin, dayFromNow, weekdayOf, target, wed, closedTue, adminPb, isAlert, TG,
  getLogs: () => logs, geminiCalls: () => geminiCalls, lastGeminiBody: () => lastGeminiBody, lastGeminiPath: () => lastGeminiPath, lastGeminiAuth: () => lastGeminiAuth, lastGeminiKey: () => lastGeminiKey, lastDoctorQuery: () => lastDoctorQuery,
  setServices: (csv) => (servicesCsv = csv), setSettings: (csv) => (settingsCsv = csv), setSettingsDown: (v) => (settingsDown = v), runCron, live });

check("no doubled day word", !JSON.stringify([replies, pushes]).includes("วันวัน"));
check("no calendar titles of others leaked", !JSON.stringify([replies, pushes]).includes("SEED-PRIVATE-TITLE"));

check("no userId in logs", !/Usecret/.test(logs));
check("no customer name or phone in logs", !logs.includes("สมชาย") && !logs.includes("0812345678"));
check("no customer text in logs", !logs.includes("มีที่จอดรถไหม") && !logs.includes("หน้าบวมมาก"));
check("no display name in logs", !logs.includes("คุณทดสอบ"));
check("old default reply never sent", !JSON.stringify(replies).includes("ขออภัยค่ะ เรื่องนี้แอดมิน"));

console.log(`\n${failed === 0 ? "ALL PASSED" : failed + " FAILED"}`);
if (failed) console.log(logs.slice(-1500));
server.kill(); mock.close(); process.exit(failed ? 1 : 0);
