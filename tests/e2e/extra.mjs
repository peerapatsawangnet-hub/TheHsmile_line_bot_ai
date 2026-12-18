import { createHmac } from "node:crypto";

const THANKS = "ยินดีค่ะ หากต้องการข้อมูลเพิ่มเติมเร่งด่วน โทร 0620389777 ค่ะ";
const MONTH_SHORT = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function run(c) {
  const { text, pb, check, q, events, pushes, replies, plan, cls, items, admin, target } = c;
  const adminPushes = () => pushes.filter((p) => p.to === "Cadmin");
  const lastAdmin = () => adminPushes().at(-1)?.messages[0];

  // เมนูบริการ (แท็บ service_menu): ปุ่ม Rich Menu "มีบริการอะไรบ้าง" ได้การ์ดรายการ แถวที่ active = FALSE ไม่แสดง
  {
    const before = adminPushes().length;
    const m = await text("มีบริการอะไรบ้าง", "Umenu");
    const list = m.msg?.contents?.body?.contents?.at(-1)?.contents?.filter((x) => x.type === "box") ?? [];
    const footer = m.msg?.contents?.footer?.contents?.map((b) => b.action?.text).join();
    check("service menu card from the sheet", m.msg?.type === "flex" && list.length === 2 && list[0].action?.text === "จัดฟันราคาเท่าไหร่" && footer === "จองคิว,คุยกับแอดมิน" && adminPushes().length === before, JSON.stringify(list.map((x) => x.action)));
  }

  async function sendBody(body, sign = true) {
    const n = replies.length;
    const res = await fetch("http://127.0.0.1:3456/api/line-webhook", {
      method: "POST",
      headers: { "content-type": "application/json", ...(sign ? { "x-line-signature": createHmac("sha256", "test-secret").update(body).digest("base64") } : {}) },
      body,
    });
    return { status: res.status, replies: replies.slice(n) };
  }

  // ---- settings tab never read yet (cold start) -> shadow, not live
  plan.set("cold-start", cls("thanks"));
  let cold = await text("cold-start", "Ucold");
  check("settings unreadable at start -> shadow, no reply", cold.msg === null && lastAdmin()?.text?.startsWith("🧪 [ทดลอง]"), lastAdmin()?.text);
  check("logged settings fallback", c.getLogs().includes('"tag":"settings_unavailable","fallback":"shadow"'));
  c.setSettingsDown(false);
  cold = await text("cold-start", "Ucold");
  check("settings readable -> live reply", cold.msg?.text === THANKS);
  c.setSettingsDown(true);
  cold = await text("cold-start", "Ucold");
  check("settings down after a good read -> last value (live)", cold.msg?.text === THANKS);
  c.setSettingsDown(false);

  // ---- webhook basics
  check("bad signature -> 401", (await sendBody(JSON.stringify({ events: [] }), false)).status === 401);
  check("signed invalid JSON -> 200", (await sendBody("{oops")).status === 200);

  // ---- regression: booking flow 9 steps, exact texts, no admin push during steps 1-7
  const U = "Ureg";
  const a0 = adminPushes().length;
  let r = await text("จองคิว", U);
  check("reg 1 service text", r.msg?.altText === `ต้องการนัดบริการใดคะ หากไม่พบบริการที่ต้องการ พิมพ์ "ขอแอดมิน" หรือโทร 062 038 9777 ได้เลยค่ะ 🦷`, r.msg?.altText);
  const bigButtons = r.msg?.contents?.footer?.contents?.map((b) => b.action) ?? [];
  check("reg 1 card only, no quick reply", r.msg?.type === "flex" && !r.msg.quickReply && bigButtons.length === 7, JSON.stringify(bigButtons));
  // order chosen by the clinic: service -> date -> period -> time -> rights -> name+phone -> visit (only without DN)
  r = await pb(items(r.msg).find((a) => a.label === "ขูดหินปูน").data, c.user(U));
  check("reg 2 date text", r.msg?.text === "ต้องการนัดวันไหนคะ", r.msg?.text);
  const dateBtn = items(r.msg).find((a) => new URLSearchParams(a.data).get("d") === target);
  r = await pb(dateBtn.data, c.user(U));
  check("reg 3 period text", r.msg?.text?.endsWith(" สะดวกช่วงไหนคะ"), r.msg?.text);
  r = await pb(items(r.msg).find((a) => a.label === "ช่วงเช้า").data, c.user(U));
  check("reg 4 suggested times text", /^ช่วงเช้าวัน.+ ยังมีคิวว่างค่ะ\nแนะนำ 2 เวลานี้ค่ะ หากไม่สะดวก กดดูเวลาอื่นได้เลยนะคะ$/.test(r.msg?.text ?? "") && items(r.msg).map((a) => a.label).slice(2).join() === "ดูเวลาอื่น,เลือกช่วงอื่น", r.msg?.text);
  r = await pb(items(r.msg).find((a) => a.label === "ดูเวลาอื่น").data, c.user(U));
  check("reg 4b all times text", r.msg?.text === "ต้องการเวลาไหนคะ");
  check("reg 4b time card: 3 per row", r.msg?.type === "flex" && r.msg.contents.footer.contents.every((row) => row.type === "box" && row.contents.length === 3));
  r = await pb(items(r.msg).find((a) => a.label === "10:45").data, c.user(U));
  check("reg 5 hold + rights text", /^กันคิววัน.+ เวลา 10:45 น\. ไว้ให้แล้วค่ะ\nใช้สิทธิการรักษาแบบไหนคะ$/.test(r.msg?.text ?? ""), r.msg?.text);
  r = await pb(items(r.msg).find((a) => a.label === "สปสช (สิทธิบัตรทอง)").data, c.user(U));
  check("reg 6 name text", r.msg?.type === "flex" && /^รายละเอียดการนัดหมาย\n📅 วัน\S+ที่ \d{1,2} \S+ 25\d\d\n🕒 เวลา 10:45 น\.\n/.test(r.msg.text) && r.msg.text.includes("🔴 กรุณาส่งข้อมูลในข้อความเดียว") && !r.msg.text.includes("เจ้าหน้าที่จะบันทึก") && r.msg.contents.footer.contents[0].action.text === "ยกเลิก", r.msg?.text);
  r = await text("ทดสอบ ระบบ 0800000000", U);
  check("reg 7 confirm card (no visit question)", r.msg?.type === "flex" && r.msg.text.endsWith("\nจองในนาม คุณทดสอบ ระบบ\nเบอร์โทรศัพท์ 08X-XXX-0000\nใช่ไหมคะ"), r.msg?.text);
  check("reg no admin push during steps 1-7", adminPushes().length === a0);
  r = await pb(items(r.msg).find((a) => a.label === "ใช่ ยืนยันข้อมูล").data, c.user(U));
  check("reg 8 request text", /^ได้รับคำขอนัดหมายแล้วค่ะ\nคุณทดสอบ ระบบ • วัน\S+ที่ \d{1,2} \S+ 25\d\d เวลา 10:45 น\.\nกรุณารอเจ้าหน้าที่ยืนยันนัดหมายอีกครั้งนะคะ$/.test(r.msg?.text ?? ""), r.msg?.text);
  const card = lastAdmin();
  check("reg 8 admin card", card?.type === "flex" && JSON.stringify(card).includes("ทดสอบ ระบบ 0800000000"));
  await c.adminPb(card.contents.footer.contents[0].action.data);
  const confirmMsg = pushes.filter((p) => p.to !== "Cadmin").at(-1);
  check("reg 9 confirmed text", confirmMsg.to === U && /^ยืนยันนัดหมายเรียบร้อยแล้วค่ะ\nคุณทดสอบ ระบบ\nวัน\S+ที่ \d{1,2} \S+ 25\d\d เวลา 10:45 น\.\nแล้วพบกันที่ The H Smile ค่ะ 😊/.test(confirmMsg.messages[0].altText) && confirmMsg.messages[0].altText.includes(`หากต้องการเปลี่ยนแปลง พิมพ์ "เปลี่ยนนัด" ได้เลยค่ะ`), confirmMsg.messages[0].altText);

  // ---- silent cases
  let g = c.geminiCalls();
  let ap = adminPushes().length;
  r = await text("โอเคค่ะ", "Uack");
  check("ack -> silent, no Gemini, no admin", r.msg === null && c.geminiCalls() === g && adminPushes().length === ap);
  r = await c.send({ type: "message", replyToken: "t", source: c.user("Usticker"), message: { type: "sticker", id: "2", packageId: "1", stickerId: "1" } });
  check("sticker -> silent", r.msg === null && c.geminiCalls() === g);
  r = await c.send({ type: "message", replyToken: "t", source: { type: "group", groupId: "Cadmin", userId: "Ux" }, message: { type: "text", id: "3", text: "เปิดกี่โมง" } });
  check("group message ignored", r.msg === null && c.geminiCalls() === g);

  // ---- thanks / faq
  plan.set("ขอบคุณค่ะ", cls("thanks"));
  r = await text("ขอบคุณค่ะ", "Uthx");
  check("thanks -> fixed reply", r.msg?.text === THANKS, r.msg?.text);

  plan.set("เปิดกี่โมงคะ", cls("faq", { found_in_faq: true, reply: "**เปิด** 10:00-19:00 น. ค่ะ" }));
  r = await text("เปิดกี่โมงคะ", "Ufaq");
  check("faq -> answer, markdown stripped", r.msg?.text === "เปิด 10:00-19:00 น. ค่ะ", r.msg?.text);
  const body = c.lastGeminiBody();

  // the sheet's own wording goes out, not Gemini's summary, with a button for พิมพ์ "..."
  plan.set("จัดฟันเท่าไหร่คะ", cls("faq", { found_in_faq: true, faq_question: "จัดฟันราคาเท่าไหร่", reply: "ประมาณหลักพันค่ะ" }));
  r = await text("จัดฟันเท่าไหร่คะ", "Ufaq");
  check("faq -> sheet answer verbatim", r.msg?.text === "จัดฟันเริ่มต้น 1,111 บาทค่ะ\nหากสนใจรายละเอียด พิมพ์คำว่า “ขอรายละเอียดการจัดฟัน” ได้เลยค่ะ", r.msg?.text);
  const detailBtn = items(r.msg)[0];
  check("faq with buttons -> big-button card, no quick reply", r.msg?.type === "flex" && !r.msg.quickReply && detailBtn?.type === "message" && detailBtn.text === "ขอรายละเอียดการจัดฟัน" && detailBtn.label.length <= 40, JSON.stringify(detailBtn));
  // seen live: Gemini picked the price row for the button text; an exact question match must win
  plan.set("ขอรายละเอียดการจัดฟัน", cls("faq", { found_in_faq: true, faq_question: "จัดฟันราคาเท่าไหร่", reply: "มีหลายโปรค่ะ" }));
  g = c.geminiCalls();
  r = await text(detailBtn?.text ?? "", "Ufaq");
  check("tap button -> full multi-line details", r.msg?.text === "🦷 โปร A\n* เดือน 1: 1,111\n* เดือน 2–11: 222" && r.msg.type === "text", r.msg?.text);
  check("exact FAQ question skips Gemini", c.geminiCalls() === g, String(c.geminiCalls() - g));
  // กดหมวด: คำตอบ FAQ แถวนั้นเป็นการ์ดรายละเอียดธีมเดียวกับเมนู ปุ่มจองเติมให้ ปุ่มในคำตอบอยู่ต่อ และกลับไปดูบริการอื่น
  {
  const d = await text("จัดฟันราคาเท่าไหร่", "Umenu");
  const head = d.msg?.contents?.body?.contents?.[0]?.contents?.[1]?.contents?.[0]?.text;
  const lines = d.msg?.contents?.body?.contents?.at(-1)?.contents?.map((x) => x.text) ?? [];
  const buttons = d.msg?.contents?.footer?.contents?.map((b) => `${b.style}:${b.action?.text}`).join();
  check("menu tap -> themed detail card", d.msg?.type === "flex" && head === "จัดฟัน" && lines[0] === "จัดฟันเริ่มต้น 1,111 บาทค่ะ" && buttons === "primary:จองคิว,secondary:ขอรายละเอียดการจัดฟัน,secondary:มีบริการอะไรบ้าง", `${head} | ${lines.join("/")} | ${buttons}`);
  }
  // a row the owner has not filled in yet must never reach the customer
  plan.set("สงกรานต์เปิดไหมคะ", cls("faq", { found_in_faq: true, faq_question: "สงกรานต์เปิดไหม / ปีใหม่เปิดไหม", reply: "[นโยบายวันหยุดนักขัตฤกษ์] ค่ะ" }));
  r = await text("สงกรานต์เปิดไหมคะ", "Ufaq");
  check("unfilled [placeholder] FAQ -> silent + admin", r.msg === null && lastAdmin()?.text?.includes("เรื่อง: คำถามที่ FAQ ยังไม่ได้เติมคำตอบ"), lastAdmin()?.text);
  plan.set("how much are braces", cls("faq", { found_in_faq: true, faq_question: "จัดฟันราคาเท่าไหร่", reply: "Braces start at 1,111 baht." }));
  r = await text("how much are braces", "Ufaq");
  check("english question -> Gemini's English reply", r.msg?.text === "Braces start at 1,111 baht.", r.msg?.text);
  // English customer taps a FAQ button: the row's answer_en goes out verbatim, Type "..." lines become English postback buttons
  r = await pb("a=faq&l=en&q=ขอรายละเอียดการจัดฟัน", c.user("Uenfaq"));
  const enFaqBtn = items(r.msg)[0];
  check("en: FAQ answer_en with English button", r.msg?.text === "🦷 Promo A\n• Month 1: 1,111" && enFaqBtn?.label === "📅 Book a consultation" && enFaqBtn.type === "postback" && new URLSearchParams(enFaqBtn.data).get("q") === "จองคิว" && enFaqBtn.displayText === "📅 Book a consultation", `${r.msg?.text} | ${JSON.stringify(enFaqBtn)}`);
  const sys = body.systemInstruction?.parts?.[0]?.text ?? "";
  const userTurn = body.contents?.[0]?.parts?.[0]?.text ?? "";
  check("prompt has intent guide + constraints", sys.includes("<intent_guide>") && sys.includes("- emergency:") && sys.includes("<constraints>"));
  check("user turn is faq then question", /^<faq>\ncategory,question,answer(,answer_en)?\r?\n/.test(userTurn) && userTurn.trim().endsWith("</question>"));
  check("JSON mode + temperature + tokens", body.generationConfig?.responseMimeType === "application/json" && body.generationConfig?.temperature === 1 && body.generationConfig?.maxOutputTokens === 1024 && body.generationConfig?.thinkingConfig?.thinkingLevel === "LOW" && Boolean(body.generationConfig?.responseSchema));
  const vertexProject = process.env.VERTEX_PROJECT_ID;
  if (vertexProject) {
    check("vertex: project/global model path", c.lastGeminiPath() === `/v1beta1/projects/${vertexProject}/locations/global/publishers/google/models/gemini-3.5-flash:generateContent`, c.lastGeminiPath());
    check("vertex: service account token, no API key", c.lastGeminiAuth().startsWith("Bearer ") && !c.lastGeminiKey());
    check("vertex: backend logged", c.getLogs().includes('"backend":"vertex"'));
  } else {
    check("studio: API key, backend logged", c.lastGeminiKey() === "k" && c.getLogs().includes('"backend":"studio"'), c.lastGeminiPath());
  }
  check("gemini log has intent + tokens", /"tag":"gemini","finishReason":"STOP","thoughtsTokenCount":5,"candidatesTokenCount":7,"intent":"faq","confidence":"high"/.test(c.getLogs()));

  plan.set("มีที่จอดรถไหม", cls("faq"));
  r = await text("มีที่จอดรถไหม", "Upark");
  let n = lastAdmin();
  check("not in faq -> silent + admin", r.msg === null && n?.text?.startsWith("🔔 มีแชทรอแอดมินตอบ\nลูกค้า: คุณทดสอบ\nเรื่อง: ถามเรื่องที่ไม่มีใน FAQ\nข้อความ: มีที่จอดรถไหม\nตอบได้ที่: LINE OA Manager"), n?.text);
  check("admin notice has no userId", !n.text.includes("Upark"));

  plan.set("ฟันผุไหม", cls("faq", { confidence: "low", found_in_faq: true, reply: "เดาเอา" }));
  r = await text("ฟันผุไหม", "Ulow");
  check("low confidence -> silent + admin", r.msg === null && lastAdmin()?.text?.includes("เรื่อง: ไม่แน่ใจว่าต้องการอะไร"));

  for (const [intent, label] of [["symptom", "เล่าอาการ"], ["late", "แจ้งมาสาย"], ["confused", "งงกับข้อความบอท"], ["request", "ขอให้ช่วย"]]) {
    plan.set(`msg-${intent}`, cls(intent));
    r = await text(`msg-${intent}`, "Uint");
    check(`${intent} -> silent + admin`, r.msg === null && lastAdmin()?.text?.includes(`เรื่อง: ${label}`));
  }
  plan.set("msg-slot_reply", cls("slot_reply"));
  r = await text("msg-slot_reply", "Uint");
  check("slot_reply -> silent + admin", r.msg === null && lastAdmin()?.text?.includes("เรื่อง: ตอบวัน/เวลา"), lastAdmin()?.text);
  for (const intent of ["greeting", "ack"]) {
    plan.set(`msg-${intent}`, cls(intent));
    ap = adminPushes().length;
    r = await text(`msg-${intent}`, "Uint");
    check(`${intent} -> silent, no admin`, r.msg === null && adminPushes().length === ap);
  }

  // ---- emergency
  plan.set("หน้าบวมมาก", cls("emergency", { confidence: "low" }));
  r = await text("หน้าบวมมาก", "Uemg");
  n = lastAdmin();
  check("emergency -> no reply to patient", r.msg === null);
  check("emergency -> @All textV2", c.TG ? c.isAlert(n) && n.text.includes("กรุณาติดต่อกลับทันที") : n?.type === "textV2" && n.text.startsWith("{everyone}\n🔴 ด่วน · อาการฉุกเฉิน") && n.substitution?.everyone?.mentionee?.type === "all", JSON.stringify(n));

  // ---- Gemini failures
  plan.set("มีคิวว่างไหมคะ", "500");
  g = c.geminiCalls();
  r = await text("มีคิวว่างไหมคะ", "Ufb");
  check("Gemini 500 + booking words -> booking flow", r.msg?.altText?.startsWith("ต้องการนัดบริการใดคะ"), r.msg?.altText);
  check("500 is not retried", c.geminiCalls() === g + 1);

  plan.set("busy-once", { once503: cls("thanks") });
  g = c.geminiCalls();
  r = await text("busy-once", "Uretry");
  check("503 once -> retried and answered", r.msg?.text === THANKS && c.geminiCalls() === g + 2 && c.getLogs().includes('"tag":"gemini_retry","status":503'));
  plan.set("busy-always", "503");
  g = c.geminiCalls();
  r = await text("busy-always", "Uretry");
  check("503 twice -> one retry only, then admin", r.msg === null && c.geminiCalls() === g + 2 && lastAdmin()?.text?.includes("ระบบขัดข้อง (Gemini)"));
  for (const kind of ["maxtokens", "badjson"]) {
    plan.set(`fail-${kind}`, kind);
    r = await text(`fail-${kind}`, "Ufail");
    check(`${kind} -> silent + admin`, r.msg === null && lastAdmin()?.text?.includes("เรื่อง: ระบบขัดข้อง (Gemini)"));
  }
  plan.set("เลือดไหลค่ะ", "500");
  r = await text("เลือดไหลค่ะ", "Ufb2");
  check("Gemini 500 + emergency words -> red alert", r.msg === null && c.isAlert(lastAdmin()));

  // ---- booking intent with slots
  const [y, m, d] = target.split("-").map(Number);
  const be = `${d}/${m}/${(y + 543) % 100}`;
  plan.set("pre1", cls("booking", { slots: { service: "ขูดหินปูน", coverage: "สปสช", date_text: be, time_text: "11.00" } }));
  r = await text("pre1", "Upre");
  const preEv = [...events.values()].find((e) => e.extendedProperties?.private?.lineUserId === "Upre" && e.status !== "cancelled");
  check("prefill service + coverage + date + time -> held at once, asks name", r.msg?.text?.startsWith("รายละเอียดการนัดหมาย") && preEv?.start.dateTime === `${target}T11:00:00+07:00` && preEv.extendedProperties.private.right === "gold", r.msg?.text);
  await text("ยกเลิก", "Upre");

  plan.set("pre2", cls("booking", { slots: { service: "ขูด หินปูน", date_text: be, period: "บ่าย" } }));
  r = await text("pre2", "Upre2");
  const pmTimes = items(r.msg).filter((a) => /^\d\d:\d\d$/.test(a.label));
  check("prefill date + period -> afternoon suggestions", r.msg?.text?.startsWith("ช่วงบ่ายวัน") && pmTimes.length === 2 && pmTimes.every((a) => a.label >= "12:00" && a.label < "16:00") && items(r.msg).every((a) => a.data.length <= 300), items(r.msg).map((a) => a.label).join());

  // ชื่อและเบอร์ที่พิมพ์มาก่อนเลือกเวลา พกไปกับปุ่มจนกันคิว แล้วได้การ์ดยืนยันเลย (คู่มือการจอง v2.1)
  const early = "จองขูดหินปูน ล่วงหน้า ทดสอบ 0866666666";
  plan.set(early, cls("booking", { slots: { service: "ขูดหินปูน", coverage: "สปสช", date_text: be, period: "บ่าย", name: "ล่วงหน้า ทดสอบ" } }));
  r = await text(early, "Uearly");
  const earlyTimes = items(r.msg).filter((a) => /^\d\d:\d\d$/.test(a.label));
  check("details typed first -> time buttons carry them", earlyTimes.length > 0 && earlyTimes.every((a) => { const p = new URLSearchParams(a.data); return p.get("pn") === "ล่วงหน้า ทดสอบ" && p.get("ph") === "0866666666" && a.data.length <= 300; }), items(r.msg).map((a) => a.data).join(" | "));
  r = await pb(earlyTimes[0].data, c.user("Uearly"));
  check("details typed first -> confirm card right after the time", r.msg?.text?.includes("จองในนาม คุณล่วงหน้า ทดสอบ\nเบอร์โทรศัพท์ 08X-XXX-6666") && items(r.msg).every((a) => !(a.data ?? "").includes("ph=")), r.msg?.text);
  await text("ยกเลิก", "Uearly");

  plan.set("pre3", cls("booking", { slots: { service: "ไม่มีบริการนี้", date_text: "วันจันทร์20" } }));
  r = await text("pre3", "Upre3");
  check("unknown service -> service list", r.msg?.altText?.startsWith("ต้องการนัดบริการใดคะ"));

  // "วัน... มีคิวว่างไหม": free times of that day first, then only services still bookable that day
  const SERVICE_TEXT = `ต้องการนัดบริการใดคะ หากไม่พบบริการที่ต้องการ พิมพ์ "ขอแอดมิน" หรือโทร 062 038 9777 ได้เลยค่ะ 🦷`;
  plan.set("free1", cls("booking", { slots: { date_text: be } }));
  r = await text("free1", "Ufree1");
  let lines = r.msg?.altText?.split("\n") ?? [];
  check("free day -> no time ranges, service question", !r.msg?.altText?.includes("มีคิวว่างช่วง") && lines.at(-1) === SERVICE_TEXT, r.msg?.altText);
  check("free day -> buttons carry the date", items(r.msg).length > 0 && items(r.msg).filter((a) => a.type === "postback").every((a) => new URLSearchParams(a.data).get("pd") === target), items(r.msg).map((a) => a.data).join(" | "));
  r = await pb(items(r.msg).find((a) => a.label === "ขูดหินปูน").data, c.user("Ufree1"));
  check("free day -> service goes straight to periods of that day", r.msg?.text?.endsWith(" สะดวกช่วงไหนคะ"), r.msg?.text);

  const [ty, tm, td] = c.closedTue.split("-").map(Number);
  plan.set("free2", cls("booking", { slots: { date_text: `${td}/${tm}/${(ty + 543) % 100}` } }));
  r = await text("free2", "Ufree2");
  lines = r.msg?.altText?.split("\n") ?? [];
  check("closed day -> no times, plain service list", lines[0]?.endsWith(" ไม่มีคิวว่างค่ะ") && lines[1] === SERVICE_TEXT && items(r.msg).length > 0 && items(r.msg).every((a) => !(a.data ?? "").includes("pd=")), r.msg?.altText);
  const note = r.msg?.contents?.body?.contents?.[0];
  check("no-slot note is bold red", note?.color === "#DC2626" && note?.weight === "bold", JSON.stringify(note));

  // "วันที่28หยุดไหม": ตอบจากแท็บเวลาจองของวันนั้น ไม่ใช่คำตอบ FAQ ทั่วไป
  const generic = cls("faq", { found_in_faq: true, reply: "ปกติคลินิกปิดวันพุธค่ะ" });
  plan.set(`วันที่${td}หยุดไหม`, generic);
  r = await text(`วันที่${td}หยุดไหม`, "Uopen1");
  const closedReply = c.replies.at(-1).messages;
  const [closedLine, legendLine] = r.msg?.text?.split("\n") ?? [];
  check("special closed day asked -> closed + schedule image", closedLine?.endsWith(`ที่ ${td} ${MONTH_SHORT[tm - 1]} คลินิกปิดค่ะ`) && legendLine === "ดูวันเปิด-ปิดทั้งเดือนได้จากตารางด้านล่างนะคะ 🔵 สีฟ้า = เปิด 🔴 สีแดง = ปิด" && closedReply[1]?.type === "image" && closedReply[1].originalContentUrl === `https://img.test/${c.closedTue.slice(0, 7)}.png` && items(r.msg).map((a) => a.text).join() === "จองคิว,คุยกับแอดมิน", r.msg?.text);
  const closedNote = r.msg?.contents?.body?.contents?.[0];
  check("closed-day line is bold red", closedNote?.text === closedLine && closedNote?.color === "#DC2626" && closedNote?.weight === "bold", JSON.stringify(closedNote));

  // "มีคิวก่อนวันที่30ไหม" ถามเป็นช่วง: ไม่ล็อกวันที่ 30 ถามบริการแบบปกติ
  plan.set(`มีคิวก่อนวันที่${td} มั้ยคะ`, cls("booking", { slots: { date_text: String(td) } }));
  r = await text(`มีคิวก่อนวันที่${td} มั้ยคะ`, "Ubefore");
  check("'ก่อนวันที่' -> no fixed date, plain service list", r.msg?.altText === SERVICE_TEXT && items(r.msg).every((a) => !(a.data ?? "").includes("pd=")), r.msg?.altText);
  const [, om, od] = target.split("-").map(Number);
  plan.set(`วันที่ ${od} คลินิกเปิดไหมคะ`, generic);
  r = await text(`วันที่ ${od} คลินิกเปิดไหมคะ`, "Uopen2");
  check("open day asked -> open, no image, not red", r.msg?.text?.endsWith(`ที่ ${od} ${MONTH_SHORT[om - 1]} คลินิกเปิดค่ะ 😊`) && c.replies.at(-1).messages.length === 1 && !r.msg?.contents?.body?.contents?.[0]?.color, r.msg?.text);
  plan.set("เปิดกี่โมงคะ", generic);
  r = await text("เปิดกี่โมงคะ", "Uopen3");
  check("no date -> FAQ answer unchanged", r.msg?.text === "ปกติคลินิกปิดวันพุธค่ะ", r.msg?.text);

  // Gemini left date_text empty: the day is read from the customer's own words
  plan.set("วันนี้มีคิวว่างไหมคะ", cls("booking"));
  r = await text("วันนี้มีคิวว่างไหมคะ", "Ufree3");
  const today = c.dayFromNow(0);
  const todayBtns = items(r.msg).filter((a) => a.type === "postback");
  check("date read from message", !r.msg?.altText?.includes("มีคิวว่างช่วง") && (r.msg?.altText?.includes(" ไม่มีคิวว่างค่ะ\n") || (todayBtns.length > 0 && todayBtns.every((a) => new URLSearchParams(a.data).get("pd") === today))), r.msg?.altText);

  plan.set("pre4", cls("booking", { multiple_patients: true }));
  r = await text("pre4", "Upre4");
  check("multiple patients -> silent + admin", r.msg === null && lastAdmin()?.text?.includes("เรื่อง: จองให้หลายคน"));

  plan.set("pre5", cls("reschedule"));
  r = await text("pre5", "Upre5");
  check("reschedule intent -> handoff card + admin", r.msg?.type === "flex" && lastAdmin()?.text?.includes("เรื่อง: ขอเปลี่ยนนัด"));

  // ---- appointment query
  plan.set("นัดกี่โมงคะ", cls("appointment_query"));
  r = await text("นัดกี่โมงคะ", "Usecret1");
  const mine = c.live().filter((e) => e.extendedProperties?.private?.lineUserId === "Usecret1" && Date.parse(e.start.dateTime) > Date.now()).sort((a, b) => Date.parse(a.start.dateTime) - Date.parse(b.start.dateTime))[0];
  const hhmm = new Date(Date.parse(mine.start.dateTime) + 7 * 3600e3).toISOString().slice(11, 16);
  check("appointment query -> time from calendar, with the patient's name", /^นัดของคุณสมชาย ใจดี คือวัน/.test(r.msg?.text ?? "") && r.msg.text.includes(`เวลา ${hhmm} น. ค่ะ`), r.msg?.text);
  // one account, two patients (booked in run.mjs): every appointment listed with names and what is still pending
  plan.set("มีกี่นัด", cls("appointment_query"));
  r = await text("มีกี่นัด", "Umom");
  check("appointment query, several -> all listed with names", /^คุณลูกค้ามี 2 นัดค่ะ 😊\n• คุณแม่ มัลติ: วัน\S+ที่ \d{1,2} \S+ เวลา 17:00 น\. \(รอเจ้าหน้าที่ยืนยัน\)\n• คุณลูก มัลติ: วัน\S+ที่ \d{1,2} \S+ เวลา 17:15 น\. \(รอเจ้าหน้าที่ยืนยัน\)$/.test(r.msg?.text ?? ""), r.msg?.text);
  {
    const card = JSON.stringify(r.msg ?? "");
    const boxes = r.msg?.contents?.body?.contents ?? [];
    check("appointment query -> card: header with count, one box per appointment", r.msg?.type === "flex" && r.msg.contents.header.backgroundColor === "#269E94" && card.includes("📋 นัดหมายของคุณ (2 นัด)") && boxes.length === 2 && JSON.stringify(boxes[0]).includes("คุณแม่ มัลติ") && JSON.stringify(boxes[1]).includes("คุณลูก มัลติ"), card.slice(0, 300));
    check("appointment query -> card: date with year, time, service, pending status", /วัน\S+ที่ \d{1,2} \S+ 25\d\d/.test(JSON.stringify(boxes[0])) && JSON.stringify(boxes[0]).includes("เวลา 17:00 น.") && JSON.stringify(boxes[0]).includes("ขูดหินปูน") && JSON.stringify(boxes[0]).includes("⏳ รอเจ้าหน้าที่ยืนยัน"), JSON.stringify(boxes[0]).slice(0, 300));
    check("appointment query -> card: เลื่อนนัด / ยกเลิกนัด", r.msg.contents.footer.contents.map((b) => b.action.text).join() === "เลื่อนนัด,ยกเลิกนัด");
  }
  r = await text("นัดกี่โมงคะ", "Unone");
  check("appointment not found -> silent + admin", r.msg === null && lastAdmin()?.text?.includes("เรื่อง: ถามเวลานัด (ไม่พบนัดในระบบ)"));

  // ---- doctor days
  events.set("doc1", { id: "doc1", status: "confirmed", summary: "หมอเข้า", start: { date: target }, end: { date: nextDay(target) } });
  r = await pb(q({ a: "visit", s: "รักษาราก", r: "sso", v: "old" }), c.user("Udoc"));
  const docDates = items(r.msg).map((a) => new URLSearchParams(a.data).get("d"));
  check("needs doctor -> only doctor days", docDates.join() === target, docDates.join());
  r = await pb(q({ a: "visit", s: "ขูดหินปูน", r: "sso", v: "old" }), c.user("Udoc"));
  check("needs_doctor FALSE -> other open days too", items(r.msg).length > 1);
  const dq = decodeURIComponent(c.lastDoctorQuery());
  check("doctor days use q filter", dq.includes("q=หมอเข้า") && dq.includes("summary"), dq.slice(0, 120));
  const other = c.dayFromNow(1) === target ? c.dayFromNow(2) : c.dayFromNow(1);
  r = await pb(q({ a: "date", s: "รักษาราก", r: "sso", v: "old", d: other }), c.user("Udoc"));
  check("needs doctor on non-doctor day -> no slots", r.msg?.text?.startsWith("วันนี้คิวเต็มแล้วค่ะ"), r.msg?.text);

  plan.set("หมอเข้าวันไหน", cls("doctor_schedule", { slots: { date_text: MONTH_SHORT[m - 1] } }));
  r = await text("หมอเข้าวันไหน", "Udoc");
  check("doctor schedule reply", r.msg?.text === `เดือน${MONTH_SHORT[m - 1]} คุณหมอเข้าวันที่ ${d} ค่ะ 😊`, r.msg?.text);
  const docMsgs = c.replies.at(-1).messages;
  check("doctor reply sends the month schedule image", docMsgs[1]?.type === "image", JSON.stringify(docMsgs[1] ?? null));
  const docQr = items(docMsgs.at(-1)).map((a) => `${a.type}:${a.text}`).join();
  check("doctor reply offers จองคิว / คุยกับแอดมิน", docQr === "message:จองคิว,message:คุยกับแอดมิน", docQr);
  plan.set("หมอเข้าเดือนไหน", cls("doctor_schedule", { slots: { date_text: MONTH_SHORT[(m + 2) % 12] } }));
  r = await text("หมอเข้าเดือนไหน", "Udoc");
  {
    // Gemini ไม่ใส่ date_text: อ่าน "เดือนมกรา" จากข้อความลูกค้าเอง
    const FULL = ["มกรา", "กุมภา", "มีนา", "เมษา", "พฤษภา", "มิถุนา", "กรกฎา", "สิงหา", "กันยา", "ตุลา", "พฤศจิกา", "ธันวา"];
    const ask = `ขอตารางเดือน${FULL[(m + 2) % 12]}`;
    plan.set(ask, cls("doctor_schedule", { slots: {} }));
    const r2 = await text(ask, "Udoc");
    check("month typed without date_text -> that month", r2.msg?.text?.startsWith(`เดือน${MONTH_SHORT[(m + 2) % 12]} `), r2.msg?.text);
  }
  check("no doctor events that month -> open days from hours tab", /^เดือน.+ คุณหมอเข้าทุกวันที่คลินิกเปิด โดยคลินิกปิดวันที่ [\d, ]+(และ \d+ )?ค่ะ 😊$/.test(r.msg?.text ?? ""), r.msg?.text);
  // "เดือนหน้า" และข้อความที่ไม่มีเดือน นับจากเดือนปัจจุบัน ไม่ใช่เดือนของวันทดสอบ (ปลายเดือนวันทดสอบอยู่เดือนถัดไป)
  const nowM = Number(c.dayFromNow(0).slice(5, 7));
  plan.set("เดือนหน้าคุณหมอเข้าวันไหนบ้าง", cls("doctor_schedule", { slots: {} }));
  r = await text("เดือนหน้าคุณหมอเข้าวันไหนบ้าง", "Udoc");
  check("เดือนหน้า without date_text -> next month", r.msg?.text?.startsWith(`เดือน${MONTH_SHORT[nowM % 12]} `), r.msg?.text);
  plan.set("หมอเข้าวันไหน มีคิวไหม", cls("doctor_schedule", { slots: {} }));
  r = await text("หมอเข้าวันไหน มีคิวไหม", "Udoc");
  check("'มีคิว' not read as March", r.msg?.text?.startsWith(`เดือน${MONTH_SHORT[nowM - 1]} `), r.msg?.text);

  // ---- several messages from one customer in one webhook call
  plan.set("สอบถามค่ะ\nมีที่จอดรถไหม", cls("faq"));
  g = c.geminiCalls();
  ap = adminPushes().length;
  const ev = (id, t) => ({ type: "message", replyToken: `rt${id}`, source: c.user("Umerge"), message: { type: "text", id, text: t } });
  await sendBody(JSON.stringify({ destination: "x", events: [ev("m1", "สอบถามค่ะ"), ev("m2", "มีที่จอดรถไหม")] }));
  check("merged into one Gemini call + one admin notice", c.geminiCalls() === g + 1 && adminPushes().length === ap + 1 && lastAdmin().text.includes("ข้อความ: สอบถามค่ะ\nมีที่จอดรถไหม"));

  // ---- settings tab: shadow mode, then bot off (cache 60s)
  c.setSettings("key,value\nbot_enabled,TRUE\nbot_mode,shadow\n");
  await sleep(61_000);
  r = await text("ขอบคุณค่ะ", "Ushadow");
  check("shadow -> no reply", r.msg === null);
  check("shadow -> admin sees would-be reply", lastAdmin()?.text === `🧪 [ทดลอง] คุณทดสอบ · thanks · บอทจะตอบ: ${THANKS}`, lastAdmin()?.text);
  ap = adminPushes().length;
  r = await text("หน้าบวมมาก", "Ushadow");
  check("shadow emergency still alerts", r.msg === null && adminPushes().slice(ap).some((p) => c.isAlert(p.messages[0])));

  c.setSettings("key,value\nbot_enabled,FALSE\nbot_mode,live\n");
  await sleep(61_000);
  ap = adminPushes().length;
  r = await text("เปิดกี่โมง", "Uoff");
  check("bot off -> silent, no admin", r.msg === null && adminPushes().length === ap);
  r = await text("จองคิว", "Uoff");
  check("bot off -> booking command silent", r.msg === null);
  r = await text("หน้าบวมมาก", "Uoff");
  check("bot off -> emergency still alerts", r.msg === null && c.isAlert(lastAdmin()));
  r = await pb(q({ a: "visit", s: "ขูดหินปูน", r: "sso", v: "old" }), c.user("Uoff"));
  check("bot off -> booking buttons silent", r.msg === null);
  c.setSettings("key,value\nbot_enabled,TRUE\nbot_mode,live\n");
}

function nextDay(iso) {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + 86400e3).toISOString().slice(0, 10);
}
