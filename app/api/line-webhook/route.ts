import { HTTPFetchError, messagingApi, validateSignature, webhook } from "@line/bot-sdk";
import { NextRequest, NextResponse } from "next/server";
import {
  describeDoctorDays,
  describeOpenDay,
  describeNextAppointment,
  handleAdminPostback,
  handleBookingDetails,
  handleBookingPostback,
  isAdminAction,
  isBookingEnabled,
  isBookingRequest,
  namedBookingTarget,
  startBooking,
  startCancel,
  startReschedule,
} from "@/lib/booking";
import { getDoctorScheduleImage } from "@/lib/booking-config";
import { exactFaqReply, faqCard, faqChoices, faqReply } from "@/lib/faq-reply";
import { LOOKUP_TIMEOUT_MS, THANKS_REPLY, THANKS_REPLY_EN } from "@/lib/config";
import { Lang, languageSwitch, looksEnglish, tr, withLang } from "@/lib/i18n";
import { setUserLang, userLang } from "@/lib/rich-menu";
import { handoffCard } from "@/lib/flex-cards";
import { detailOf, getServiceMenu, isServiceMenuRequest, menuItemFor, serviceDetailCard, serviceMenuCard } from "@/lib/service-menu";
import { Classification, classifyMessage } from "@/lib/gemini";
import {
  isAppointmentChangeCommand,
  isCancelCommand,
  isHandoffCommand,
  isRescheduleCommand,
  isUrgentButton,
  notifyAdmin,
  notifyEmergency,
  notifyShadow,
  URGENT_REASON,
} from "@/lib/handoff";
import { getLineClient } from "@/lib/line";
import { getSettings } from "@/lib/settings";
import { getFaqCsv } from "@/lib/sheet";
import { monthNameIn, parseMonthText } from "@/lib/thai-datetime";
import { decide, Decision, fallbackIntent, isAck } from "@/lib/triage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// ไม่ให้ Next.js cache การเรียก LINE หรือ Google
export const fetchCache = "force-no-store";
export const maxDuration = 30;  // การจองเรียก Calendar หลายครั้ง

type Message = messagingApi.Message;

async function sendReply(replyToken: string, messages: Message | Message[]): Promise<void> {
  try {
    await getLineClient().replyMessage({
      replyToken,
      messages: Array.isArray(messages) ? messages : [messages],
    });
  } catch (err) {
    // reply token ใช้ได้ครั้งเดียว จึงไม่ retry และไม่ throw ต่อ
    console.error(JSON.stringify({
      tag: "line_reply_failed",
      status: err instanceof HTTPFetchError ? err.status : undefined,
      body: err instanceof HTTPFetchError ? err.body : undefined,
      detail: err instanceof Error ? err.message : String(err),
    }));
  }
}

const text = (value: string): Message => ({ type: "text", text: value });

// ปุ่มส่งเป็นข้อความ จึงเข้าคำสั่งตรงเดียวกับที่พิมพ์เอง (คำอังกฤษก็เป็นคำสั่งจองคิว/ติดต่อแอดมิน)
const doctorNextSteps = (): messagingApi.QuickReply => ({
  items: [tr("จองคิว", "Book appointment"), tr("คุยกับแอดมิน", "Talk to staff")].map((label) => ({
    type: "action",
    action: { type: "message", label, text: label },
  })),
});

// ภาษาที่ตอบ: ลูกค้าที่เลือก Rich Menu ภาษาอังกฤษ หรือพิมพ์ข้อความภาษาอังกฤษล้วน (ตอบข้อความนั้นเป็นอังกฤษ)
async function languageFor(userId: string, message: string): Promise<Lang> {
  if ((await userLang(userId)) === "en") return "en";
  return looksEnglish(message) ? "en" : "th";
}

// คืน null ถ้าเกินเวลา เพื่อไม่ให้รวมแล้วเกินงบเวลาของข้อความ
async function withinLookupBudget<T>(work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      console.error(JSON.stringify({ tag: "lookup_timeout" }));
      resolve(null);
    }, LOOKUP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } catch (err) {
    console.error(JSON.stringify({
      tag: "lookup_error",
      status: (err as { status?: number }).status,
      detail: err instanceof Error ? err.message : String(err),
    }));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// getFaqCsv log สาเหตุไว้แล้ว (sheet_unavailable / sheet_empty) คืน null เพื่อจัดประเภทต่อได้โดยไม่มี FAQ
function loadFaq(): Promise<string | null> {
  return getFaqCsv().catch(() => null);
}

async function classify(
  message: string,
  faqPromise: Promise<string | null> = loadFaq(),
): Promise<{ result: Classification | null; faqAvailable: boolean }> {
  const faq = await faqPromise;
  return { result: await classifyMessage(faq ?? "", message), faqAvailable: faq !== null };
}

// Gemini ใช้ไม่ได้: เดาจากคำสำคัญ ไม่อย่างนั้นแจ้งแอดมิน
function fallbackDecision(message: string): Decision {
  const guess = fallbackIntent(message);
  if (guess === "emergency") return { kind: "emergency" };
  if (guess === "booking") return { kind: "booking", slots: {} };
  return { kind: "notify", reason: "ระบบขัดข้อง (Gemini)" };
}

async function doctorAnswer(
  dateText: string | undefined,
  message: string,
  now: number,
): Promise<{ answer: string | null; image: string | null }> {
  if (!isBookingEnabled()) return { answer: null, image: null };
  // Gemini มักไม่ใส่ "เดือนหน้า" ใน date_text จึงดูจากข้อความลูกค้า
  // Gemini ไม่ใส่ date_text ("ขอตารางเดือนมกรา") ก็อ่านชื่อเดือนจากข้อความลูกค้า (monthNameIn ไม่อ่านชื่อย่อโดด ๆ
  // เพราะ "มีคิว" จะถูกอ่านเป็น "มีค")
  const monthText = /เดือนหน้า/.test(message)
    ? "เดือนหน้า"
    : dateText && monthNameIn(dateText) ? dateText : monthNameIn(message) ?? dateText;
  const { year, month } = parseMonthText(monthText, now);
  const [answer, image] = await Promise.all([
    withinLookupBudget(describeDoctorDays(year, month, now)),
    withinLookupBudget(getDoctorScheduleImage(`${year}-${String(month).padStart(2, "0")}`)),
  ]);
  return { answer, image };
}

// ส่งรูปเข้ากลุ่มแอดมินด้วย เพื่อให้เห็นเหมือนที่ลูกค้าจะได้รับ
async function previewForShadow(decision: Decision, message: string): Promise<{ text: string; image?: string | null }> {
  if (decision.kind === "reply" && decision.image) return { text: decision.text, image: decision.image };
  if (decision.kind !== "doctor") return { text: describeForShadow(decision) };
  const { answer, image } = await doctorAnswer(decision.dateText, message, Date.now());
  if (!answer) return { text: "(เงียบ + แจ้งแอดมิน: ถามวันที่คุณหมอเข้า (ไม่พบในปฏิทิน))" };
  return { text: image ? answer : `${answer}\n(ไม่มีรูปตารางเดือนนี้)`, image };
}

function describeForShadow(decision: Decision): string {
  switch (decision.kind) {
    case "reply": return decision.text;
    case "thanks": return THANKS_REPLY;
    case "booking": return "(เข้า flow จองคิว)";
    case "handoff": return `(การ์ดติดต่อกลับ + แจ้งแอดมิน: ${decision.reason})`;
    case "reschedule": return "(ให้เลือกวันเวลาใหม่ ถ้าไม่พบนัดผ่าน LINE ส่งการ์ดติดต่อกลับ + แจ้งแอดมิน)";
    case "cancel": return "(ถามย้ำแล้วส่งคำขอยกเลิกให้แอดมินกดยืนยัน ถ้าไม่พบนัดผ่าน LINE ส่งการ์ดติดต่อกลับ + แจ้งแอดมิน)";
    case "appointment": return "(ตอบเวลานัดจากปฏิทิน)";
    case "doctor": return "(ตอบวันที่คุณหมอเข้า)";
    case "silent": return "(เงียบ)";
    case "notify": return `(เงียบ + แจ้งแอดมิน: ${decision.reason})`;
    case "emergency": return "(เงียบ + แจ้งด่วน)";
  }
}

// นัดที่จองผ่าน LINE ให้ลูกค้าเลือกเวลาใหม่เอง นัดอื่นหรือระบบขัดข้อง ส่งต่อแอดมินแบบเดิม
async function reschedule(userId: string, replyToken: string, message: string): Promise<void> {
  const reply = isBookingEnabled() ? await startReschedule(userId) : null;
  if (reply) return sendReply(replyToken, reply);
  console.log(JSON.stringify({ tag: "handoff" }));
  await Promise.all([notifyAdmin(userId, "ขอเปลี่ยนนัด", message), sendReply(replyToken, handoffCard())]);
}

async function cancel(userId: string, replyToken: string, message: string): Promise<void> {
  const reply = isBookingEnabled() ? await startCancel(userId) : null;
  if (reply) return sendReply(replyToken, reply);
  console.log(JSON.stringify({ tag: "handoff" }));
  await Promise.all([notifyAdmin(userId, "ขอยกเลิกนัด", message), sendReply(replyToken, handoffCard())]);
}

async function act(decision: Decision, userId: string, replyToken: string, message: string): Promise<void> {
  const now = Date.now();
  switch (decision.kind) {
    case "reply": {
      // คำตอบที่มีปุ่มเป็นการ์ดปุ่มใหญ่ แบบเดียวกับการ์ดจองคิว หมวดจากเมนูบริการเป็นการ์ดรายละเอียด
      let answer: Message;
      if (decision.detail) {
        const { body, choices } = faqChoices(decision.text, decision.buttons);
        answer = serviceDetailCard(decision.detail, body, choices);
      } else {
        answer = decision.buttons ? faqCard(decision.text, decision.buttons) : text(decision.text);
      }
      if (!decision.image) return sendReply(replyToken, answer);
      return sendReply(replyToken, [answer, { type: "image", originalContentUrl: decision.image, previewImageUrl: decision.image }]);
    }
    case "thanks":
      return sendReply(replyToken, text(tr(THANKS_REPLY, THANKS_REPLY_EN)));
    case "silent":
      return;
    case "notify":
      return notifyAdmin(userId, decision.reason, message);
    case "emergency":
      return notifyEmergency(userId, message);
    case "handoff":
      await Promise.all([notifyAdmin(userId, decision.reason, message), sendReply(replyToken, handoffCard())]);
      return;
    case "reschedule":
      return reschedule(userId, replyToken, message);
    case "cancel":
      return cancel(userId, replyToken, message);
    case "booking": {
      if (!isBookingEnabled()) return notifyAdmin(userId, "ขอนัด (ระบบจองปิดอยู่)", message);
      const reply = await startBooking(userId, message, decision.slots);
      if (reply) await sendReply(replyToken, reply);
      return;
    }
    case "appointment": {
      const answer = isBookingEnabled() ? await withinLookupBudget(describeNextAppointment(userId, now)) : null;
      if (answer) return sendReply(replyToken, text(answer));
      return notifyAdmin(userId, "ถามเวลานัด (ไม่พบนัดในระบบ)", message);
    }
    case "doctor": {
      const { answer, image } = await doctorAnswer(decision.dateText, message, now);
      if (!answer) return notifyAdmin(userId, "ถามวันที่คุณหมอเข้า (ไม่พบในปฏิทิน)", message);
      const messages: Message[] = [text(answer)];
      if (image) messages.push({ type: "image", originalContentUrl: image, previewImageUrl: image });
      // ลูกค้ามักอยากนัดต่อ ปุ่มส่งเป็นข้อความ จึงเข้าคำสั่งตรงเดียวกับที่พิมพ์เอง
      messages[messages.length - 1] = { ...messages[messages.length - 1], quickReply: doctorNextSteps() };
      return sendReply(replyToken, messages);
    }
  }
}

async function handleText(userId: string, replyToken: string, message: string): Promise<void> {
  console.log(JSON.stringify({ tag: "line_message", length: message.length }));
  // อ่าน FAQ พร้อมกับ settings เพื่อเหลือเวลาให้ Gemini มากขึ้น (มี cache 60 วินาที)
  const faqPromise = loadFaq();
  const settings = await getSettings();

  // ปิดบอท: เงียบทุกข้อความ แต่อาการฉุกเฉินยังต้องถึงแอดมิน
  if (!settings.enabled) {
    const { result } = await classify(message, faqPromise);
    const emergency = result ? result.intent === "emergency" : fallbackIntent(message) === "emergency";
    if (emergency) await notifyEmergency(userId, message);
    return;
  }

  // สลับภาษา: LINE จำ Rich Menu ของลูกค้าคนนี้ไว้ ข้อความต่อ ๆ ไปจึงตอบภาษาใหม่
  const switchTo = languageSwitch(message);
  if (switchTo) {
    await setUserLang(userId, switchTo);
    console.log(JSON.stringify({ tag: "language_switch", lang: switchTo }));
    return withLang(switchTo, () => sendReply(replyToken, text(tr(
      "เปลี่ยนเป็นภาษาไทยแล้วค่ะ 😊 มีอะไรให้ช่วยไหมคะ",
      "Switched to English 😊 How can we help you?",
    ))));
  }

  // คำสั่งตรงทำงานแบบเดิมเสมอ
  if (isRescheduleCommand(message)) return reschedule(userId, replyToken, message);
  if (isCancelCommand(message)) return cancel(userId, replyToken, message);
  if (isUrgentButton(message)) {
    console.log(JSON.stringify({ tag: "handoff" }));
    await Promise.all([notifyAdmin(userId, URGENT_REASON, message), sendReply(replyToken, handoffCard())]);
    return;
  }
  if (isHandoffCommand(message)) {
    const reason = isAppointmentChangeCommand(message) ? "ขอเปลี่ยนหรือยกเลิกนัด" : "ขอคุยกับแอดมิน";
    console.log(JSON.stringify({ tag: "handoff" }));
    await Promise.all([notifyAdmin(userId, reason, message), sendReply(replyToken, handoffCard())]);
    return;
  }

  // "มีบริการอะไรบ้าง" (ปุ่ม Rich Menu): การ์ดรายการบริการจากแท็บ service_menu ไม่มีแท็บหรืออ่านไม่ได้ใช้คำตอบ FAQ เดิม
  if (isServiceMenuRequest(message)) {
    const items = await withinLookupBudget(getServiceMenu());
    if (items && items.length > 0) {
      console.log(JSON.stringify({ tag: "service_menu", items: items.length }));
      return sendReply(replyToken, serviceMenuCard(items));
    }
  }

  if (isBookingEnabled()) {
    // ลูกค้าที่กำลังกรอกชื่อและเบอร์ต้องอยู่ใน flow ห้ามผ่าน classifier
    const details = await handleBookingDetails(userId, message);
    if (details) return sendReply(replyToken, details);
    // "นัดปรึกษารากฟันเทียม" (ปุ่มในคำตอบ FAQ) เข้าการจองบริการนั้นเลย
    const named = await namedBookingTarget(message);
    if (named || isBookingRequest(message)) {
      const reply = await startBooking(userId, message, named ? { service: named } : {});
      if (reply) await sendReply(replyToken, reply);
      return;
    }
  }

  if (isAck(message)) return;

  // ข้อความตรงกับคำถามใน FAQ ทุกตัวอักษร (มักมาจากปุ่ม) ตอบแถวนั้นเลย ไม่ให้ Gemini เลือกแถวอื่น
  const exact = exactFaqReply(await faqPromise, message);
  const { result, faqAvailable } = exact
    ? { result: null, faqAvailable: true }
    : await classify(message, faqPromise);
  let decision: Decision = result ? decide(result, faqAvailable) : fallbackDecision(message);
  const faq = exact ?? (result && decision.kind === "reply" ? faqReply(await faqPromise, result, message) : null);
  if (faq) {
    decision = faq.kind === "reply"
      ? { kind: "reply", text: faq.text, buttons: faq.buttons }
      : { kind: "notify", reason: "คำถามที่ FAQ ยังไม่ได้เติมคำตอบ" };
    // กดหมวดจากการ์ดเมนูบริการ: คำตอบเดียวกันแต่เป็นการ์ดรายละเอียดธีมเดียวกับเมนู
    if (decision.kind === "reply") {
      const item = await withinLookupBudget(menuItemFor(message));
      if (item) decision = { ...decision, detail: detailOf(item) };
    }
  }
  // "วันที่28หยุดไหม" ตอบจากแท็บเวลาจองของวันนั้นเลย แทนคำตอบ FAQ ทั่วไป ("ปกติปิดวันพุธ…")
  // ไม่แตะเคสฉุกเฉิน จองคิว หรือเรื่องอื่นที่ classifier จัดไว้
  if ((decision.kind === "reply" || decision.kind === "notify") && isBookingEnabled()) {
    const openDay = await withinLookupBudget(describeOpenDay(message, Date.now()));
    if (openDay) {
      // วันที่ปิด: ส่งรูปตารางคุณหมอเดือนนั้น (แท็บ doctor_schedule) ให้ดูวันเปิดวันอื่นเอง (เจ้าของสั่ง)
      const image = openDay.closed ? await withinLookupBudget(getDoctorScheduleImage(openDay.month)) : null;
      const legend = tr(
        "ดูวันเปิด-ปิดทั้งเดือนได้จากตารางด้านล่างนะคะ 🔵 สีฟ้า = เปิด 🔴 สีแดง = ปิด",
        "See the whole month in the schedule below 🔵 blue = open 🔴 red = closed",
      );
      decision = image
        ? { kind: "reply", text: `${openDay.text}\n${legend}`, buttons: doctorNextSteps(), image }
        : { kind: "reply", text: openDay.text, buttons: doctorNextSteps() };
    }
  }
  console.log(JSON.stringify({ tag: "decision", kind: decision.kind, fallback: !result && !exact, exactFaq: Boolean(exact) }));

  // โหมดทดลอง: ไม่ตอบลูกค้า ส่งสิ่งที่บอทจะทำเข้ากลุ่มแอดมิน แต่เคสฉุกเฉินยังแจ้งจริง
  if (settings.mode === "shadow") {
    if (decision.kind === "emergency") await notifyEmergency(userId, message);
    const preview = await previewForShadow(decision, message);
    await notifyShadow(userId, exact ? "faq" : result?.intent ?? "fallback", preview.text, preview.image);
    return;
  }
  await act(decision, userId, replyToken, message);
}

async function handlePostback(event: webhook.PostbackEvent): Promise<void> {
  const { postback, replyToken, source } = event;
  if (!replyToken) return;

  // ปุ่มยืนยันนัดกดได้เฉพาะในกลุ่มแอดมินเท่านั้น
  if (isAdminAction(postback.data)) {
    const fromAdminGroup =
      source?.type === "group" &&
      (source as webhook.GroupSource).groupId === process.env.ADMIN_GROUP_ID;
    if (fromAdminGroup) await sendReply(replyToken, await handleAdminPostback(postback.data));
    return;
  }

  if (source?.type !== "user") return;
  const { userId } = source as webhook.UserSource;
  const params = new URLSearchParams(postback.data);
  // ปุ่มของลูกค้าภาษาอังกฤษพก l=en ปุ่มอื่นใช้ภาษาตาม Rich Menu
  const lang: Lang = params.get("l") === "en" ? "en" : userId ? await userLang(userId) : "th";

  // ปุ่มในคำตอบ FAQ ภาษาอังกฤษ: ลูกค้าเห็นป้ายภาษาอังกฤษ บอทได้คำภาษาไทย ทำเหมือนลูกค้าพิมพ์คำนั้นเอง
  if (params.get("a") === "faq") {
    const question = params.get("q") ?? "";
    if (userId && question) await withLang(lang, () => handleText(userId, replyToken, question));
    return;
  }

  // ปิดบอทแล้วไม่ตอบปุ่มในขั้นจองคิว แต่ปุ่มยืนยันมาตามนัดยังใช้ได้
  const isAttendance = params.get("a") === "attend";
  if (!isAttendance && !(await getSettings()).enabled) return;

  const reply = await withLang(lang, () => handleBookingPostback(postback.data, userId));
  if (reply) await sendReply(replyToken, reply);
}

async function handleEvent(event: webhook.Event): Promise<void> {
  try {
    // log groupId ไว้ใช้ตั้ง ADMIN_GROUP_ID ตอนเชิญบอทเข้ากลุ่มแอดมิน
    if (event.type === "join" && event.source?.type === "group") {
      console.log(JSON.stringify({
        tag: "line_join",
        groupId: (event.source as webhook.GroupSource).groupId,
      }));
      return;
    }

    if (event.type === "postback") return await handlePostback(event as webhook.PostbackEvent);

    // ตอบเฉพาะแชตส่วนตัว ไม่อย่างนั้นบอทจะตอบทุกข้อความในกลุ่มแอดมิน
    if (event.type !== "message" || event.source?.type !== "user") return;
    const { message, replyToken, source } = event as webhook.MessageEvent;
    const { userId } = source as webhook.UserSource;
    if (!replyToken || !userId) return;

    // สติกเกอร์ รูป ไฟล์: เงียบ
    if (message.type !== "text") return;
    const content = (message as webhook.TextMessageContent).text;
    const lang = await languageFor(userId, content);
    await withLang(lang, () => handleText(userId, replyToken, content));
  } catch (err) {
    console.error(JSON.stringify({
      tag: "unhandled",
      stack: err instanceof Error ? err.stack : String(err),
    }));
  }
}

// LINE อาจส่งหลายข้อความของลูกค้าคนเดียวกันมาในครั้งเดียว: รวมเป็นข้อความเดียว
// เพื่อจัดประเภทครั้งเดียวและแจ้งแอดมินครั้งเดียว ตอบด้วย reply token ของข้อความล่าสุด
function mergeTextMessages(events: webhook.Event[]): webhook.Event[] {
  const merged: webhook.Event[] = [];
  const byUser = new Map<string, webhook.MessageEvent>();
  for (const event of events) {
    const userId = event.source?.type === "user" ? (event.source as webhook.UserSource).userId : undefined;
    const isText = event.type === "message" && (event as webhook.MessageEvent).message.type === "text";
    const earlier = userId && isText ? byUser.get(userId) : undefined;
    if (!userId || !isText) {
      merged.push(event);
      continue;
    }
    const current = event as webhook.MessageEvent;
    if (!earlier) {
      const copy = { ...current, message: { ...current.message } } as webhook.MessageEvent;
      byUser.set(userId, copy);
      merged.push(copy);
      continue;
    }
    const content = earlier.message as webhook.TextMessageContent;
    content.text = `${content.text}\n${(current.message as webhook.TextMessageContent).text}`;
    earlier.replyToken = current.replyToken;
  }
  return merged;
}

export async function POST(req: NextRequest) {
  // ต้องอ่าน raw body ก่อน parse เพราะ signature คำนวณจาก body ดิบ
  const body = await req.text();
  const signature = req.headers.get("x-line-signature");
  const secret = process.env.LINE_CHANNEL_SECRET;

  if (!signature || !secret || !validateSignature(body, secret, signature)) {
    console.warn(JSON.stringify({
      tag: "signature_invalid",
      ip: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim(),
    }));
    return new NextResponse(null, { status: 401 });
  }

  // หลังผ่าน signature ต้องตอบ 200 เสมอ ไม่อย่างนั้น LINE จะส่ง event เดิมซ้ำ
  try {
    const { events = [] } = JSON.parse(body) as webhook.CallbackRequest;
    // รอ reply ให้เสร็จก่อน return เพราะ Vercel อาจปิด function กลางทาง
    await Promise.allSettled(mergeTextMessages(events).map(handleEvent));
  } catch (err) {
    console.error(JSON.stringify({
      tag: "unhandled",
      stack: err instanceof Error ? err.stack : String(err),
    }));
  }

  return new NextResponse(null, { status: 200 });
}
