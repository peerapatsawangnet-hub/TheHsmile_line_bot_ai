import { AsyncLocalStorage } from "node:async_hooks";
import { messagingApi } from "@line/bot-sdk";
import { ALL_RIGHTS, BookingHours, getBookingHours, getServices, Service, TimeRange } from "./booking-config";
import {
  CalendarEvent,
  deleteEvent,
  getEvent,
  insertEvent,
  listDoctorDays,
  listEvents,
  patchEvent,
} from "./calendar";
import {
  BOOKING_CAPACITY_PER_SLOT,
  BOOKING_DAYS_AHEAD,
  BOOKING_HOLD_MINUTES,
  BOOKING_MIN_LEAD_MINUTES,
  BOOKING_SLOT_MINUTES,
  CALENDAR_COLOR_CONFIRMED,
  CALENDAR_COLOR_PENDING,
  CALENDAR_COLOR_UNCONFIRMED,
  CLINIC_PHONE,
} from "./config";
import { AdminNotice, hasAdminChannel, sendToAdmin } from "./admin-channel";
import {
  AdminCardAction,
  appointmentConfirmedCard,
  AppointmentItem,
  appointmentsCard,
  BOOKING_CARD_NOTE,
  bookingActions,
  bookingRequestCard,
  ChoiceButton,
  choiceCard,
  confirmDetailsCard,
  detailsCard,
  pickPatientCard,
  politeName,
  reminderCard,
  serviceSectionsCard,
  withCardNote,
} from "./flex-cards";
import type { Slots } from "./gemini";
import { notifyAdmin } from "./handoff";
import { getLineClient } from "./line";
import { currentLang, isEn, parseLang, tr, withLang } from "./i18n";
import { findDn } from "./patients";
import { MONTH_SHORT, parseDateText, parsePeriod, parseTimeText } from "./thai-datetime";

type Message = messagingApi.Message;

const OFFSET = "+07:00";
const OFFSET_MS = 7 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MAX_QUICK_REPLIES = 13;
const MAX_NAME_LENGTH = 100;
const SUGGESTED_TIMES = 2;
const PENDING_PREFIX = "[รอแอดมิน] ";

const BOOKING_TRIGGERS = ["จองคิว", "จองนัด", "ขอนัด", "อยากนัด", "นัดหมอ", "นัดหมาย", "book appointment", "book an appointment", "make an appointment"];
// ok/no: ยืนยันหรือปฏิเสธนัดและคำขอเลื่อนนัด cx/ck: ยืนยันยกเลิกนัดหรือไม่ยกเลิก
const ADMIN_ACTIONS = new Set(["ok", "no", "cx", "ck"]);
const CANCEL_PREFIX = "[ขอยกเลิก] ";
const otherServiceLabel = () => tr("บริการอื่น ๆ / ติดต่อแอดมิน", "Other service / talk to staff");
// แอดมินเห็นข้อความนี้ในกลุ่ม จึงรู้ว่าลูกค้าอยากนัดบริการที่ไม่มีในปุ่ม ทั้งสองแบบเข้าคำสั่งติดต่อแอดมิน
const otherServiceText = () => tr("ขอแอดมิน (นัดบริการอื่น)", "talk to staff (other service)");

// label/labelEn คือปุ่มที่ลูกค้าเห็น summary คือคำในชื่อนัดและการ์ดแอดมิน (ภาษาไทยเสมอ)
type Choice = { label: string; labelEn: string };
const RIGHTS: Record<string, Choice & { summary: string }> = {
  gold: { label: "สปสช (สิทธิบัตรทอง)", labelEn: "Gold Card (UCS)", summary: "สปสช" },
  sso: { label: "ประกันสังคม", labelEn: "Social Security", summary: "ประกันสังคม" },
  self: { label: "ชำระเอง", labelEn: "Self-pay", summary: "ชำระเอง" },
};
const VISITS: Record<string, Choice & { summary: string }> = {
  old: { label: "เคยมาแล้ว", labelEn: "I've been here before", summary: "เคยมาแล้ว" },
  new: { label: "มาครั้งแรก", labelEn: "First visit", summary: "คนไข้ใหม่" },
};
const PERIODS: Record<string, Choice & { from: number; to: number }> = {
  am: { label: "ช่วงเช้า", labelEn: "Morning", from: 0, to: 12 * 60 },
  pm: { label: "ช่วงบ่าย", labelEn: "Afternoon", from: 12 * 60, to: 16 * 60 },
  eve: { label: "ช่วงเย็น", labelEn: "Evening", from: 16 * 60, to: 24 * 60 },
};
const label = (choice: Choice) => tr(choice.label, choice.labelEn);
// ชื่อบริการและหมวดที่ลูกค้าเห็น ข้อมูลใน postback และชื่อนัดยังเป็นชื่อไทยใน Sheet
const serviceLabel = (service: Service) => (isEn() && service.nameEn) || service.name;
const groupLabel = (services: Service[], group: string) =>
  (isEn() && services.find((service) => service.group === group && service.groupEn)?.groupEn) || group;
// ชื่อสิทธิในข้อความบอกลูกค้าว่าบริการไหนใช้สิทธิอะไรได้ (cond คือคำหลัง "ตามเงื่อนไขของ")
const RIGHT_NAMES: Record<string, { th: string; en: string; cond: string }> = {
  gold: { th: "สิทธิบัตรทอง", en: "Gold Card", cond: "สปสช" },
  sso: { th: "สิทธิประกันสังคม", en: "Social Security", cond: "ประกันสังคม" },
};
const COVERAGES: Record<string, string> = { สปสช: "gold", ประกันสังคม: "sso", ชำระเอง: "self" };

// ข้อมูลที่ลูกค้าบอกมาแล้วในข้อความแรก ส่งต่อไปกับปุ่มทุกขั้นจนถึงขั้นที่ใช้
type Prefill = { right?: string; date?: string; period?: string; start?: number };

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (minutes: number) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

export function isBookingEnabled(): boolean {
  return Boolean(
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL &&
    process.env.GOOGLE_PRIVATE_KEY &&
    process.env.GOOGLE_CALENDAR_ID &&
    process.env.SERVICES_CSV_URL &&
    process.env.HOURS_CSV_URL &&
    hasAdminChannel(),
  );
}

export function isBookingRequest(text: string): boolean {
  const lower = text.toLowerCase();
  return BOOKING_TRIGGERS.some((trigger) => lower.includes(trigger));
}

export function isAdminAction(data: string): boolean {
  return ADMIN_ACTIONS.has(new URLSearchParams(data).get("a") ?? "");
}

export function toIso(date: string, minutes: number): string {
  return `${date}T${clock(minutes)}:00${OFFSET}`;
}

// RFC3339 ไม่รับชั่วโมง 24 จึงใช้เที่ยงคืนของวันถัดไปเป็นเวลาจบของวัน
export function endOfDay(date: string): string {
  return new Date(Date.parse(toIso(date, 0)) + DAY_MS).toISOString();
}

export function dateAt(now: number, daysAhead: number): string {
  return new Date(now + OFFSET_MS + daysAhead * DAY_MS).toISOString().slice(0, 10);
}

// ภาษาอังกฤษ: "Saturday 21 Nov"
export function formatDate(value: string): string {
  return new Intl.DateTimeFormat(isEn() ? "en-GB" : "th-TH", {
    timeZone: "Asia/Bangkok",
    weekday: "long",
    day: "numeric",
    month: "short",
  }).format(new Date(value)).replace(",", "");
}

// ป้ายปุ่ม quick reply ยาวได้ไม่เกิน 20 ตัวอักษร
function shortDate(value: string): string {
  if (isEn()) {
    return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Bangkok", weekday: "short", day: "numeric", month: "short" })
      .format(new Date(value)).replace(",", "");
  }
  return formatDate(value).replace(/^วัน/, "").replace("ที่ ", " ");
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat("th-TH", {
    timeZone: "Asia/Bangkok",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

export function formatWhen(startIso: string): string {
  return tr(`${formatDate(startIso)} เวลา ${formatTime(startIso)} น.`, `${formatDate(startIso)} at ${formatTime(startIso)}`);
}

// การ์ดและชื่อนัดฝั่งแอดมินเป็นภาษาไทยเสมอ แม้ลูกค้าใช้ภาษาอังกฤษ
const formatWhenTh = (startIso: string) => withLang("th", () => formatWhen(startIso));

function rangesFor(date: string, hours: BookingHours): TimeRange[] {
  return hours.dates[date] ?? hours.weekly[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? [];
}

function isExpiredHold(event: CalendarEvent, now: number): boolean {
  const until = event.extendedProperties?.private?.holdUntil;
  return Boolean(until) && Number(until) <= now;
}

function countsForCapacity(event: CalendarEvent, now: number): boolean {
  return Boolean(event.start?.dateTime && event.end?.dateTime) &&
    event.status !== "cancelled" &&
    event.transparency !== "transparent" &&
    !isExpiredHold(event, now);
}

// นับเฉพาะเวลา ไม่อ่านชื่อหรือเบอร์ของคนไข้คนอื่น
async function loadEvents(timeMin: string, timeMax: string, now: number): Promise<CalendarEvent[]> {
  const events = await listEvents({ timeMin, timeMax });
  // ลบคิวที่ลูกค้ากันไว้แต่ไม่ได้กรอกข้อมูล ไม่ให้ค้างในปฏิทิน
  await Promise.allSettled(
    events.filter((event) => isExpiredHold(event, now)).map((event) => deleteEvent(event.id)),
  );
  return events.filter((event) => countsForCapacity(event, now));
}

function overlapCount(events: CalendarEvent[], startMs: number, endMs: number): CalendarEvent[] {
  return events.filter((event) =>
    startMs < Date.parse(event.end?.dateTime ?? "") && endMs > Date.parse(event.start?.dateTime ?? ""),
  );
}

function hasCapacity(events: CalendarEvent[], startMs: number, minutes: number): boolean {
  const endMs = startMs + minutes * MINUTE_MS;
  for (let t = startMs; t < endMs; t += BOOKING_SLOT_MINUTES * MINUTE_MS) {
    if (overlapCount(events, t, t + BOOKING_SLOT_MINUTES * MINUTE_MS).length >= BOOKING_CAPACITY_PER_SLOT) {
      return false;
    }
  }
  return true;
}

function freeSlots(date: string, ranges: TimeRange[], minutes: number, events: CalendarEvent[], now: number): number[] {
  const earliest = now + BOOKING_MIN_LEAD_MINUTES * MINUTE_MS;
  const slots: number[] = [];
  for (const { open, close } of ranges) {
    for (let start = open; start + minutes <= close; start += BOOKING_SLOT_MINUTES) {
      const startMs = Date.parse(toIso(date, start));
      if (startMs >= earliest && hasCapacity(events, startMs, minutes)) slots.push(start);
    }
  }
  return slots;
}

// การ์ดปุ่มใหญ่ ไม่มีปุ่มเล็กด้านล่าง (เจ้าของเลือกเอาออกเพราะซ้ำกัน) columns > 1 จัดปุ่มเป็นตาราง (วัน เวลา)
// ยังจำกัด 13 ปุ่มต่อการ์ด ให้การ์ดไม่ยาวเกินไป วันที่เกินแบ่งหน้าด้วย "วันถัดไป ›"
function choices(text: string, items: ChoiceButton[], columns = 1): Message {
  return choiceCard(text, items.slice(0, MAX_QUICK_REPLIES), columns);
}

// ชื่อและเบอร์ที่ลูกค้าพิมพ์มาก่อนเลือกเวลา เช่น "จองขูดหินปูน สมชาย ใจดี 0812345678" (คู่มือการจอง v2.1)
// ไม่มีที่เก็บสถานะ จึงพกไปกับปุ่มทุกขั้น (pn, ph) จนกันคิวแล้วใส่ลงคิวนั้น ปุ่มหลังกันคิวไม่พกแล้ว
// เก็บใน AsyncLocalStorage ของแต่ละ event เหมือนภาษา postback data ไม่ถูก log
// ask: ข้อความบอกว่าจองให้คนอื่น ("จองให้ลูก" "รอบนี้คุณแม่จะไปเอง") ไม่ใส่ชื่อที่จำไว้ให้เอง ให้เลือกคนหรือเพิ่มคนใหม่ก่อน
type EarlyDetails = { name?: string; phone?: string; ask?: boolean };
const earlyStore = new AsyncLocalStorage<EarlyDetails>();
const EARLY_NAME_LENGTH = 60;
const withEarly = <T>(details: EarlyDetails, fn: () => T): T => earlyStore.run(details, fn);
const earlyDetails = (): EarlyDetails => earlyStore.getStore() ?? {};

function earlyFrom(params: URLSearchParams): EarlyDetails {
  const name = (params.get("pn") ?? "").trim().slice(0, EARLY_NAME_LENGTH);
  const phone = params.get("ph") ?? "";
  return {
    ...(name ? { name } : {}),
    ...(/^\+?\d{9,15}$/.test(phone) ? { phone } : {}),
    ...(params.get("pk") === "1" ? { ask: true } : {}),
  };
}

// "จองให้ลูก" "นัดให้คุณแม่" "รอบนี้คุณแม่จะไปเอง" "book for my son" (คู่มือการจอง v2.1 ข้อ 2 และข้อ 5)
const FOR_SOMEONE =
  /ให้(?:คุณ)?(?:ลูก|แม่|พ่อ|สามี|ภรรยา|แฟน|หลาน|ยาย|ปู่|ย่า|น้อง|คนอื่น|คนในครอบครัว|เพื่อน)|(?:คุณ)?(?:ลูก|แม่|พ่อ|สามี|ภรรยา|แฟน|หลาน)\S{0,6}(?:จะ)?(?:ไป|มา)เอง|\bfor (?:my )?(?:son|daughter|child|kid|kids|mother|mom|mum|father|dad|wife|husband|someone else|another person)\b/i;
export const bookingForSomeoneElse = (text: string): boolean => FOR_SOMEONE.test(text);

// ไม่ encode ภาษาไทย เพราะ postback data ยาวได้ไม่เกิน 300 ตัวอักษร
// ลูกค้าภาษาอังกฤษ: ทุกปุ่มพก l=en ขั้นถัดไปจึงตอบภาษาเดิมโดยไม่ต้องจำ
export function postbackData(params: Record<string, string>): string {
  const early = earlyDetails();
  return Object.entries({
    ...params,
    ...(early.name ? { pn: early.name } : {}),
    ...(early.phone ? { ph: early.phone } : {}),
    ...(early.ask ? { pk: "1" } : {}),
    ...(isEn() ? { l: "en" } : {}),
  })
    .map(([key, value]) => `${key}=${value.replace(/[&=%+]/g, encodeURIComponent)}`)
    .join("&");
}

function logBookingError(err: unknown): void {
  console.error(JSON.stringify({
    tag: "booking_error",
    status: (err as { status?: number }).status,
    detail: err instanceof Error ? err.message : String(err),
  }));
}

// ค่าที่ทุกปุ่มหลังเลือกสิทธิต้องส่งต่อ x คือนัดเดิมเมื่อกำลังเลื่อนนัด
// จองใหม่ยังไม่รู้สิทธิและประเภทคนไข้ (ถามหลังกันคิว) จึงส่งเฉพาะค่าที่มี
function flowParams(service: Service, right: string, visit: string, replaces: string): Record<string, string> {
  return {
    s: service.name,
    ...(right ? { r: right } : {}),
    ...(visit ? { v: visit } : {}),
    ...(replaces ? { x: replaces } : {}),
  };
}

function withPrefix(prefix: string, message: Message): Message {
  if (message.type === "flex") return withCardNote(prefix, message);
  return { ...message, text: `${prefix}\n${(message as messagingApi.TextMessage).text}` } as Message;
}

function prefillParams(prefill: Prefill): Record<string, string> {
  const params: Record<string, string> = {};
  if (prefill.right) params.pr = prefill.right;
  if (prefill.date) params.pd = prefill.date;
  if (prefill.period) params.pp = prefill.period;
  if (prefill.start !== undefined) params.pt = String(prefill.start);
  return params;
}

function prefillFrom(params: URLSearchParams): Prefill {
  const right = params.get("pr") ?? "";
  const date = params.get("pd") ?? "";
  const period = params.get("pp") ?? "";
  const start = Number(params.get("pt") ?? NaN);
  return {
    right: RIGHTS[right] ? right : undefined,
    date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined,
    period: PERIODS[period] ? period : undefined,
    start: Number.isInteger(start) && start >= 0 && start < 24 * 60 ? start : undefined,
  };
}

function periodOf(start: number): string {
  return Object.entries(PERIODS).find(([, { from, to }]) => start >= from && start < to)?.[0] ?? "am";
}

// slot ที่แปลงไม่ได้ทิ้งไป ให้ flow ถามเอง
// ไม่มี date_text (Gemini ไม่ใส่หรือใช้ไม่ได้) ลองอ่านวันจากข้อความลูกค้า เช่น "วันนี้มีคิวว่างไหม"
// "มีคิวก่อนวันที่30ไหม" "หลังวันจันทร์" ถามเป็นช่วง ไม่ใช่วันนั้น ไม่เติมวัน ให้ลูกค้าเลือกจากการ์ดวันเอง
// "ก่อนเที่ยง" เป็นเรื่องเวลา ไม่นับ
const DATE_RANGE = /(?:ก่อน|หลัง|ภายใน|ไม่เกิน|จนถึง|ตั้งแต่)\s*(?:วัน|\d)|\b(?:before|after|until|by)\s+(?:the\s+)?(?:\d|mon|tue|wed|thu|fri|sat|sun|next|this|tomorrow)/i;

function prefillFromSlots(slots: Slots, now: number, text = ""): Prefill {
  const dateText = slots.date_text || text;
  const ranged = DATE_RANGE.test(`${slots.date_text ?? ""} ${text}`);
  const parsed = dateText && !ranged ? parseDateText(dateText, now) : null;
  const start = slots.time_text ? parseTimeText(slots.time_text) ?? undefined : undefined;
  const period = start !== undefined ? periodOf(start) : slots.period ? parsePeriod(slots.period) ?? undefined : undefined;
  return {
    right: slots.coverage ? COVERAGES[slots.coverage.replace(/\./g, "")] : undefined,
    // วันกับวันที่ไม่ตรงกัน (เช่น "วันจันทร์20" แต่ 20 เป็นวันศุกร์) ให้ลูกค้าเลือกวันเอง
    date: parsed && !parsed.weekdayMismatch ? parsed.date : undefined,
    period,
    start,
  };
}

const nameKey = (name: string) => name.replace(/\s+/g, "").toLowerCase();

// "นัดปรึกษารากฟันเทียม" หรือ "จองคิวฟอกสีฟัน" (มักมาจากปุ่มในคำตอบ FAQ) ตรงกับชื่อบริการหรือกลุ่มพอดี
// คืนชื่อนั้นเพื่อเข้าการจองทันทีโดยไม่ผ่าน Gemini
export async function namedBookingTarget(text: string): Promise<string | null> {
  const match = text.trim().match(/^(?:นัด|จอง(?:คิว)?)\s*(.+)$/);
  if (!match) return null;
  const services = await getServices().catch(() => []);
  const names = [...services.map(({ name }) => name), ...services.map(({ group }) => group).filter(Boolean)];
  return names.find((name) => nameKey(name) === nameKey(match[1])) ?? null;
}

function matchService(services: Service[], name: string | undefined): Service | undefined {
  const wanted = name ? nameKey(name) : "";
  if (!wanted) return undefined;
  const key = (service: Service) => nameKey(service.name);
  const exact = services.find((service) => key(service) === wanted);
  if (exact) return exact;
  const partial = services.filter((service) => key(service).includes(wanted) || wanted.includes(key(service)));
  return partial.length === 1 ? partial[0] : undefined;
}

// วันที่คุณหมอเข้าในช่วงที่เปิดจอง ถ้ายังไม่มีการลงวันคุณหมอในช่วงนี้เลย ไม่จำกัดวัน
// กันการจองปิดทั้งหมดเพราะยังไม่ได้ลงตาราง
async function doctorDays(service: Service, now: number): Promise<Set<string> | null> {
  if (!service.needsDoctor) return null;
  const days = await listDoctorDays(toIso(dateAt(now, 0), 0), endOfDay(dateAt(now, BOOKING_DAYS_AHEAD)));
  if (days.length === 0) {
    console.warn(JSON.stringify({ tag: "doctor_days_missing" }));
    return null;
  }
  return new Set(days);
}

export async function findUserEvents(key: string, userId: string, now: number): Promise<CalendarEvent[]> {
  const events = await listEvents({
    privateExtendedProperty: `${key}=${userId}`,
    timeMin: new Date(now).toISOString(),
  });
  return events.filter((event) => event.status !== "cancelled" && !isExpiredHold(event, now));
}

// บัญชีเดียวมีหลายนัดได้ (แม่จองให้ลูก เจ้าของสั่ง 2026-12) ปุ่ม "จองนัดเพิ่ม" เริ่มจองใหม่ (a=svcs)
function existingBookingMessage(event: CalendarEvent, prefill: Prefill = {}): Message {
  // ส่งเป็นข้อความ จึงเข้าคำสั่งตรงเดียวกับที่ลูกค้าพิมพ์เอง
  const when = formatWhen(event.start?.dateTime ?? "");
  const more = tr("จองนัดเพิ่ม (ให้คนอื่น)", "Book another appointment");
  return choices(
    tr(
      `คุณลูกค้ามีนัดอยู่แล้ว${when} ค่ะ หากต้องการเปลี่ยนแปลง พิมพ์ "เปลี่ยนนัด" หรือโทร ${CLINIC_PHONE} ได้เลยนะคะ หากต้องการจองให้คนอื่น กด "จองนัดเพิ่ม" ได้เลยค่ะ`,
      `You already have an appointment on ${when}. To change it, tap a button below or call ${CLINIC_PHONE}. To book for someone else, tap "Book another appointment".`,
    ),
    // ส่งเป็นข้อความคำสั่ง (ไทยหรืออังกฤษ ตามภาษาลูกค้า) จึงเข้าคำสั่งเลื่อน/ยกเลิกนัดเดียวกับที่พิมพ์เอง
    [
      ...[["เลื่อนนัด", "Reschedule"], ["ยกเลิกนัด", "Cancel appointment"]].map(([command, en], i) => ({
        label: tr(command, en),
        data: "",
        displayText: tr(command, en),
        message: true,
        secondary: i > 0,
      })),
      { label: more, data: postbackData({ a: "svcs", ...prefillParams(prefill) }), displayText: more, secondary: true },
    ],
  );
}

class NoServicesError extends Error {}

// note คือบรรทัดที่เติมด้านบนคำถาม
// แท็บบริการมีคอลัมน์ category: การ์ดแบ่งหมวด เปิด 2 หมวดแรกไว้ (คุณหมอเลือก) หมวดอื่นพับ กดชื่อหมวดแล้วเปิดหมวดนั้น (a=cat)
const DEFAULT_OPEN_SECTIONS = 2;

function sectionsCard(services: Service[], entries: { category: string; button: ChoiceButton }[], prefill: Prefill, openCategory: string): Message {
  const order: string[] = [];
  for (const { category } of entries) if (!order.includes(category)) order.push(category);
  // บริการที่ไม่ได้ใส่หมวดไปอยู่หมวดสุดท้าย
  const keys = [...order.filter(Boolean), ...(order.includes("") ? [""] : [])];
  const titleOf = (key: string) => {
    if (!key) return tr("อื่น ๆ", "Others");
    const en = services.find((service) => service.category === key && service.categoryEn)?.categoryEn;
    return (isEn() && en) || key;
  };
  const isOpen = (key: string, index: number) =>
    openCategory ? key === (openCategory === "-" ? "" : openCategory) : index < DEFAULT_OPEN_SECTIONS;
  return serviceSectionsCard(
    keys.map((key, index) => ({
      title: titleOf(key),
      buttons: entries.filter(({ category }) => category === key).map(({ button }) => button),
      open: isOpen(key, index),
      toggle: postbackData({ a: "cat", c: key || "-", ...prefillParams(prefill) }),
    })),
    { label: otherServiceLabel(), data: "", displayText: otherServiceText(), message: true },
    tr(`หากไม่พบบริการที่ต้องการ โทร. ${CLINIC_PHONE}`, `Can't find your service? Call ${CLINIC_PHONE}`),
  );
}

async function askService(prefill: Prefill = {}, only?: Service[], note = "", openCategory = ""): Promise<Message> {
  const services = only ?? await getServices();
  if (services.length === 0) {
    console.error(JSON.stringify({ tag: "booking_no_services" }));
    throw new NoServicesError("no active services");
  }
  const message = serviceChoiceMessage(services, prefill, openCategory);
  return note ? withPrefix(note, message) : message;
}

// การ์ดเลือกบริการจากรายการบริการ (แยกออกมาให้ทดสอบได้โดยไม่อ่าน Sheet)
export function serviceChoiceMessage(services: Service[], prefill: Prefill = {}, openCategory = ""): Message {
  // บริการที่มี group เดียวกันรวมเป็นปุ่มเดียว อยู่ตำแหน่งของบริการแรกในกลุ่ม (หมวดของปุ่มกลุ่มคือหมวดของบริการแรก)
  const sorted: { category: string; button: ChoiceButton }[] = [];
  const groups = new Set<string>();
  for (const service of services) {
    const { name, group, category } = service;
    if (!group) {
      const shown = serviceLabel(service);
      sorted.push({ category, button: { label: shown, data: postbackData({ a: "svc", s: name, ...prefillParams(prefill) }), displayText: shown } });
    } else if (!groups.has(group)) {
      groups.add(group);
      const shown = groupLabel(services, group);
      sorted.push({ category, button: { label: shown, data: postbackData({ a: "grp", g: group, ...prefillParams(prefill) }), displayText: shown } });
    }
  }
  if (services.some(({ category }) => category)) return sectionsCard(services, sorted, prefill, openCategory);
  const entries = sorted.map(({ button }) => button);
  return choices(
    tr(
      `ต้องการนัดบริการใดคะ หากไม่พบบริการที่ต้องการ พิมพ์ "ขอแอดมิน" หรือโทร ${CLINIC_PHONE} ได้เลยค่ะ 🦷`,
      `Which service would you like to book? If you can't find it, tap "Other service" or call ${CLINIC_PHONE} 🦷`,
    ),
    [
      ...entries.slice(0, MAX_QUICK_REPLIES - 1),
      // ส่งเป็นข้อความ จึงเข้าคำสั่งตรง: การ์ดติดต่อกลับ + แจ้งแอดมิน ไม่เข้าการจองปกติ
      // ปุ่มแดงอาการเร่งด่วนเอาออกแล้ว (เจ้าของสั่ง) คำสั่งใน handoff.ts ยังรับการ์ดเก่าที่ค้างในแชต
      { label: otherServiceLabel(), data: "", displayText: otherServiceText(), message: true },
    ],
  );
}

const inBookingWindow = (date: string, now: number) => date >= dateAt(now, 0) && date <= dateAt(now, BOOKING_DAYS_AHEAD);

// วันแรกที่จองบริการนี้ได้ ตามคอลัมน์ min_days_ahead (เช่น ฟอกสีฟัน ZOOM ล่วงหน้า 7 วัน)
const earliestDate = (service: Service, now: number) => dateAt(now, service.minDaysAhead);

// บริการที่ยังจองวันนั้นได้: มีเวลาว่างอย่างน้อยหนึ่งเวลา และคุณหมอเข้าถ้าบริการต้องใช้คุณหมอ
async function openOnDate(services: Service[], date: string, now: number): Promise<Service[]> {
  const ranges = rangesFor(date, await getBookingHours());
  if (ranges.length === 0) return [];
  const withDoctor = services.find((service) => service.needsDoctor);
  const [events, allowed] = await Promise.all([
    loadEvents(toIso(date, 0), endOfDay(date), now),
    withDoctor ? doctorDays(withDoctor, now) : null,
  ]);
  const doctorIn = !allowed || allowed.has(date);
  return services.filter((service) =>
    date >= earliestDate(service, now) &&
    (!service.needsDoctor || doctorIn) &&
    freeSlots(date, ranges, service.minutes, events, now).length > 0);
}

// ลูกค้าถามคิวว่างของวันหนึ่ง: ให้เลือกเฉพาะบริการที่ยังจองวันนั้นได้ แล้วไปขั้นเลือกช่วงของวันนั้นเลย
// ไม่บอกช่วงเวลาว่างรวมบนการ์ด (เจ้าของสั่งเอาออก) เวลาที่ถูกต้องขึ้นกับบริการ จึงบอกหลังเลือกบริการ
// วันที่อยู่นอกช่วงเปิดจองถามบริการตามปกติ ขั้นหลังเลือกประเภทลูกค้าจะบอกเองว่าไม่มีคิว
async function askServiceForDate(services: Service[], prefill: Prefill, date: string, now: number, openCategory = ""): Promise<Message> {
  if (!inBookingWindow(date, now)) return askService(prefill, undefined, "", openCategory);
  const day = formatDate(`${date}T12:00:00${OFFSET}`);
  const open = await openOnDate(services, date, now);
  if (open.length === 0) {
    return askService({ right: prefill.right }, undefined, tr(`${day} ไม่มีคิวว่างค่ะ`, `Sorry, ${day} is fully booked.`));
  }
  const missing = open.length < services.length
    ? tr(
      `บริการที่ไม่อยู่ในปุ่มด้านล่าง ${day} คิวเต็ม คุณหมอไม่เข้า หรือต้องจองล่วงหน้ามากกว่านี้ค่ะ`,
      `Services not listed below are fully booked on ${day}, or need to be booked further ahead.`,
    )
    : "";
  return askService(prefill, open, missing, openCategory);
}

// เลือกบริการในกลุ่ม เช่น "ครอบฟัน / ทำฟันปลอม" ถ้าลูกค้าถามวันมา แสดงเฉพาะบริการที่วันนั้นจองได้
async function askGroup(group: string, prefill: Prefill, now: number): Promise<Message> {
  const all = (await getServices()).filter((service) => service.group === group);
  if (all.length === 0) return askService(prefill);
  const open = prefill.date && inBookingWindow(prefill.date, now) ? await openOnDate(all, prefill.date, now) : all;
  const services = open.length > 0 ? open : all;
  return withPrefix(
    groupLabel(all, group),
    choices(
      tr(
        "สนใจรับบริการประเภทใดคะ กรุณาเลือกบริการที่ต้องการ หากไม่แน่ใจสามารถให้ทันตแพทย์ตรวจประเมินก่อนได้ค่ะ 🦷",
        "Which treatment are you interested in? If you're not sure, the dentist can examine you first 🦷",
      ),
      [
        ...services.slice(0, MAX_QUICK_REPLIES - 1).map((service) => ({
          label: serviceLabel(service),
          data: postbackData({ a: "svc", s: service.name, ...prefillParams(prefill) }),
          displayText: serviceLabel(service),
        })),
        {
          label: tr("‹ บริการอื่น", "‹ Other services"),
          data: postbackData({ a: "svcs", ...prefillParams(prefill) }),
          displayText: tr("ดูบริการอื่น", "Other services"),
          secondary: true,
        },
      ],
    ),
  );
}

// ลำดับคำถาม (คุณหมอเลือก): บริการ → วัน → ช่วง → เวลา → สิทธิ → ชื่อ+เบอร์ → เคยมาไหม (เฉพาะคนที่ไม่พบ DN)
// ลูกค้าเห็นเวลาว่างก่อน สิทธิไม่มีผลกับคิวจึงถามหลังกันคิวแล้ว
// บริการที่แท็บบริการตั้ง accepts_rights = FALSE ใช้ได้แค่ชำระเอง ไม่ถามสิทธิ
// ไม่ขึ้นบรรทัด "บริการ…ชำระเองค่ะ ใช้สิทธิ…ไม่ได้นะคะ" แล้ว เจ้าของสั่งตัดออก (2026-12) คนไข้งง
async function continueAfterService(service: Service, prefill: Prefill, userId: string, now: number): Promise<Message> {
  if (!service.acceptsRights) return continueToTime(service, "self", prefill, userId, now);
  const right = prefill.right && service.rights.includes(prefill.right) ? prefill.right : "";
  // ใช้ได้บางสิทธิ เช่น ผ่าฟันคุดใช้ประกันสังคมได้ บัตรทองไม่ได้ (เจ้าของสั่ง 2026-12) บอกตั้งแต่ขั้นแรก
  const allowed = Object.keys(RIGHT_NAMES).filter((code) => service.rights.includes(code));
  const excluded = Object.keys(RIGHT_NAMES).filter((code) => !service.rights.includes(code));
  if (excluded.length > 0) {
    const names = (codes: string[], key: "th" | "en" | "cond") => codes.map((code) => RIGHT_NAMES[code][key]).join(tr(" หรือ ", " or "));
    return withPrefix(
      tr(
        `บริการ${service.name}ใช้${names(allowed, "th")}ได้ตามเงื่อนไขของ${names(allowed, "cond")}ค่ะ ใช้${names(excluded, "th")}ไม่ได้นะคะ`,
        `${serviceLabel(service)}: ${names(allowed, "en")} can be used under its conditions. ${names(excluded, "en")} can't be used for this service.`,
      ),
      await continueToTime(service, right, { ...prefill, right: right || undefined }, userId, now),
    );
  }
  return continueToTime(service, right, { ...prefill, right: right || undefined }, userId, now);
}

// ข้ามขั้นวัน ช่วง และเวลาที่ลูกค้าบอกมาแล้ว ถ้าวันหรือเวลานั้นไม่ว่างให้เลือกใหม่ตามปกติ
async function continueToTime(
  service: Service,
  right: string,
  prefill: Prefill,
  userId: string,
  now: number,
): Promise<Message> {
  const { date, period, start } = prefill;
  const inRange = date && date >= dateAt(now, 0) && date <= dateAt(now, BOOKING_DAYS_AHEAD);
  if (!date) return askDate(service, right, "", now);
  const slots = inRange ? await slotsForDate(service, date, now) : [];
  if (slots.length === 0) {
    const day = formatDate(`${date}T12:00:00${OFFSET}`);
    return withPrefix(tr(`${day} ไม่มีคิวว่างค่ะ`, `Sorry, ${day} is fully booked.`), await askDate(service, right, "", now));
  }
  if (start !== undefined && slots.includes(start)) {
    return holdSlot(service, right, date, periodOf(start), start, userId, now);
  }
  if (period) return askTime(service, right, "", date, period, now);
  return askPeriod(service, right, "", date, now);
}

// ถามหลังกันคิวแล้ว ปุ่มอ้างถึงคิวที่กันไว้ (e) จึงไม่ต้องพกข้อมูลขั้นก่อนหน้า
function rightsCard(eventId: string, when: string, allowed: string[] = ALL_RIGHTS): Message {
  return withPrefix(
    tr(`กันคิว${when} ไว้ให้แล้วค่ะ`, `We're holding ${when} for you.`),
    choices(
      tr("ใช้สิทธิการรักษาแบบไหนคะ", "How will you pay for this treatment?"),
      Object.entries(RIGHTS).filter(([code]) => allowed.includes(code)).map(([code, choice]) => ({
        label: label(choice),
        data: postbackData({ a: "hr", e: eventId, r: code }),
        displayText: label(choice),
      })),
    ),
  );
}


// วันว่างมีมากกว่าปุ่ม quick reply จึงแบ่งหน้า from คือวันแรกของหน้านี้
async function askDate(
  service: Service,
  right: string,
  visit: string,
  now: number,
  from = "",
  replaces = "",
): Promise<Message> {
  const hours = await getBookingHours();
  const lastDate = dateAt(now, BOOKING_DAYS_AHEAD);
  const [events, allowed] = await Promise.all([
    loadEvents(new Date(now).toISOString(), endOfDay(lastDate), now),
    doctorDays(service, now),
  ]);

  const items: ChoiceButton[] = [];
  for (let i = service.minDaysAhead; i <= BOOKING_DAYS_AHEAD; i++) {
    const date = dateAt(now, i);
    if (date < from) continue;
    if (allowed && !allowed.has(date)) continue;
    if (freeSlots(date, rangesFor(date, hours), service.minutes, events, now).length === 0) continue;
    const noon = `${date}T12:00:00${OFFSET}`;
    items.push({
      label: shortDate(noon),
      data: postbackData({ a: "date", ...flowParams(service, right, visit, replaces), d: date }),
      displayText: formatDate(noon),
    });
  }

  if (items.length === 0) {
    return {
      type: "text",
      text: tr(
        `ขออภัยค่ะ ช่วง ${BOOKING_DAYS_AHEAD} วันนี้คิว${service.name}เต็ม กรุณาโทร ${CLINIC_PHONE} นะคะ 🙏`,
        `Sorry, ${serviceLabel(service)} is fully booked for the next ${BOOKING_DAYS_AHEAD} days. Please call ${CLINIC_PHONE} 🙏`,
      ),
    };
  }
  let page = items;
  if (items.length > MAX_QUICK_REPLIES) {
    page = items.slice(0, MAX_QUICK_REPLIES - 1);
    const next = new URLSearchParams(items[page.length].data).get("d") ?? "";
    page.push({
      label: tr("วันถัดไป ›", "More dates ›"),
      data: postbackData({ a: "dates", ...flowParams(service, right, visit, replaces), f: next }),
      displayText: tr("ดูวันถัดไป", "More dates"),
      secondary: true,
    });
  }
  const card = choices(tr("ต้องการนัดวันไหนคะ", "Which day would you like?"), page, 2);
  // บอกเหตุผลที่วันใกล้ ๆ ไม่ขึ้น เฉพาะหน้าแรก
  return service.minDaysAhead > 0 && !from
    ? withPrefix(
      tr(
        `บริการ${service.name}ต้องจองล่วงหน้าอย่างน้อย ${service.minDaysAhead} วันค่ะ`,
        `${serviceLabel(service)} must be booked at least ${service.minDaysAhead} days ahead.`,
      ),
      card,
    )
    : card;
}

// ทุกทางที่จะกันคิว (ปุ่ม ข้อความที่บอกวันมา เลื่อนนัด) ผ่านที่นี่ จึงกันวันที่เร็วกว่า min_days_ahead ได้ทั้งหมด
async function slotsForDate(service: Service, date: string, now: number): Promise<number[]> {
  if (date < earliestDate(service, now)) return [];
  const ranges = rangesFor(date, await getBookingHours());
  if (ranges.length === 0) return [];
  const [events, allowed] = await Promise.all([
    loadEvents(toIso(date, 0), endOfDay(date), now),
    doctorDays(service, now),
  ]);
  if (allowed && !allowed.has(date)) return [];
  return freeSlots(date, ranges, service.minutes, events, now);
}

async function askPeriod(
  service: Service,
  right: string,
  visit: string,
  date: string,
  now: number,
  replaces = "",
): Promise<Message> {
  const slots = await slotsForDate(service, date, now);
  if (slots.length === 0) {
    return withPrefix(tr("วันนี้คิวเต็มแล้วค่ะ", "Sorry, that day is now fully booked."), await askDate(service, right, visit, now, "", replaces));
  }

  const params = flowParams(service, right, visit, replaces);
  const items: ChoiceButton[] = Object.entries(PERIODS)
    .filter(([, { from, to }]) => slots.some((start) => start >= from && start < to))
    .map(([code, choice]) => ({
      label: label(choice),
      data: postbackData({ a: "period", ...params, d: date, p: code }),
      displayText: label(choice),
    }));
  // ลูกค้าที่ถามวันมาเอง (ข้ามการ์ดเลือกวัน) ต้องมีทางเปลี่ยนวันได้
  const otherDay = tr("เลือกวันอื่น", "Another day");
  items.push({ label: otherDay, data: postbackData({ a: "dates", ...params }), displayText: otherDay, secondary: true });
  const day = formatDate(`${date}T12:00:00${OFFSET}`);
  return choices(tr(`${day} สะดวกช่วงไหนคะ`, `What time of day suits you on ${day}?`), items);
}

async function askTime(
  service: Service,
  right: string,
  visit: string,
  date: string,
  period: string,
  now: number,
  replaces = "",
  all = false,
): Promise<Message> {
  const periodChoice = PERIODS[period] ?? PERIODS.am;
  const { from, to } = periodChoice;
  const daySlots = await slotsForDate(service, date, now);
  const slots = daySlots.filter((start) => start >= from && start < to);
  if (slots.length === 0) {
    return withPrefix(
      tr("ช่วงนี้คิวเต็มแล้วค่ะ", "Sorry, that part of the day is now fully booked."),
      await askPeriod(service, right, visit, date, now, replaces),
    );
  }

  const params = flowParams(service, right, visit, replaces);
  const buttons = (times: number[]): ChoiceButton[] => times.map((start) => ({
    label: clock(start),
    data: postbackData({ a: "slot", ...params, d: date, p: period, t: String(start) }),
    displayText: tr(`${clock(start)} น.`, clock(start)),
  }));
  // ลูกค้าพิมพ์ "แล้วช่วงเย็นล่ะ" บอทไม่รู้ว่ากำลังจองวันไหน (ไม่มีที่เก็บสถานะ) จึงต้องมีปุ่มกลับไปเลือกช่วง
  const otherPeriod = daySlots.some((start) => start < from || start >= to);
  const otherPeriodLabel = tr("เลือกช่วงอื่น", "Another time of day");
  const back: ChoiceButton[] = otherPeriod
    ? [{ label: otherPeriodLabel, data: postbackData({ a: "date", ...params, d: date }), displayText: otherPeriodLabel, secondary: true }]
    : [];
  const day = formatDate(`${date}T12:00:00${OFFSET}`);
  const note = tr(`${periodChoice.label}${day} ยังมีคิวว่างค่ะ`, `We have openings on ${day} (${periodChoice.labelEn.toLowerCase()}).`);
  if (all || slots.length <= SUGGESTED_TIMES) {
    const list = choices(
      tr("ต้องการเวลาไหนคะ", "Which time would you like?"),
      [...buttons(slots.slice(0, MAX_QUICK_REPLIES - back.length)), ...back],
      3,
    );
    return all ? list : withPrefix(note, list);
  }

  // เสนอเวลาว่างที่เร็วที่สุดก่อน ช่วยเติมคิวต้นช่วงและให้ลูกค้าตัดสินใจเร็ว
  const moreTimes = tr("ดูเวลาอื่น", "Other times");
  return withPrefix(
    note,
    choices(
      tr(
        `แนะนำ ${SUGGESTED_TIMES} เวลานี้ค่ะ หากไม่สะดวก กดดูเวลาอื่นได้เลยนะคะ`,
        `Here are the ${SUGGESTED_TIMES} earliest times. If neither suits you, tap "Other times".`,
      ),
      [
        ...buttons(slots.slice(0, SUGGESTED_TIMES)),
        {
          label: moreTimes,
          data: postbackData({ a: "times", ...params, d: date, p: period }),
          displayText: moreTimes,
          secondary: true,
        },
        ...back,
      ],
      2,
    ),
  );
}

// การเช็กคิวกับการสร้างนัดไม่ได้ทำพร้อมกัน จึงเช็กซ้ำหลังสร้าง ถ้าเกินคิวและมาทีหลังให้ถอนของตัวเอง
async function lostRace(event: CalendarEvent, startMs: number, minutes: number, now: number): Promise<boolean> {
  const endMs = startMs + minutes * MINUTE_MS;
  const events = await loadEvents(new Date(startMs).toISOString(), new Date(endMs).toISOString(), now);
  for (let t = startMs; t < endMs; t += BOOKING_SLOT_MINUTES * MINUTE_MS) {
    const ordered = overlapCount(events, t, t + BOOKING_SLOT_MINUTES * MINUTE_MS).sort(
      (a, b) => Date.parse(a.created ?? "") - Date.parse(b.created ?? "") || a.id.localeCompare(b.id),
    );
    const position = ordered.findIndex(({ id }) => id === event.id);
    if (position >= BOOKING_CAPACITY_PER_SLOT) return true;
  }
  return false;
}

async function holdSlot(
  service: Service,
  chosenRight: string,
  date: string,
  period: string,
  start: number,
  userId: string,
  now: number,
): Promise<Message> {
  // คิวที่กันไว้แต่ยังกรอกไม่เสร็จไม่นับเป็นนัด ลูกค้าเปลี่ยนใจกดเวลาใหม่ได้ (ลบคิวเดิมหลังกันคิวใหม่สำเร็จ)
  const [{ bookings, holds }, patients] = await Promise.all([userEvents(userId, now), knownPatients(userId, now)]);
  // คนไข้ที่มีนัดรออยู่แล้วไม่ใช้เป็นค่าเริ่มต้น (แม่มีนัดแล้วกดจองเพิ่ม ให้ลูกหรือคนใหม่ก่อน)
  const booked = new Set(bookings.map((event) => nameKey(event.extendedProperties?.private?.patientName ?? "")));
  const free = patients.filter(({ name }) => !booked.has(nameKey(name)));
  // ลำดับ: ชื่อและเบอร์ที่ลูกค้าพิมพ์มาก่อนเลือกเวลา → ที่กรอกไว้ในคิวก่อนหน้า (เช่น เวลาเดิมเต็มตอนกดยืนยัน)
  // → บัญชีที่รู้จักคนเดียวใช้คนนั้น → หลายคนให้เลือกก่อน (pick) ห้ามเลือกคนล่าสุดให้เอง (คู่มือการจอง v2.1 ข้อ 3)
  const given = earlyDetails();
  const previous = [...holds]
    .sort((a, b) => Date.parse(b.created ?? "") - Date.parse(a.created ?? ""))
    .map((hold) => hold.extendedProperties?.private ?? {})
    .find((props) => props.name || props.phone);
  let carry: PrivateProps = { name: null, phone: null };
  let pick = false;
  if (given.name || given.phone) {
    // พิมพ์มาแต่ชื่อของคนไข้ที่บัญชีนี้เคยจองให้ ใช้เบอร์ที่คลินิกยืนยันแล้ว
    const known = given.name && !given.phone ? patients.find(({ name }) => nameKey(name) === nameKey(given.name ?? "")) : undefined;
    carry = { name: given.name ?? null, phone: given.phone ?? known?.phone ?? null };
  } else if (previous) {
    carry = { name: previous.name ?? null, phone: previous.phone ?? null };
  } else if (given.ask) {
    // จองให้คนอื่น: แม้บัญชีรู้จักคนเดียวก็ไม่ใส่ชื่อนั้นให้ ไม่มีใครให้เลือกได้การ์ดกรอกข้อมูล
    pick = free.length > 0;
  } else if (patients.length > 1 && free.length > 0) {
    pick = true;
  } else if (free[0]) {
    carry = { name: free[0].name, phone: free[0].phone };
  }

  // ปุ่มเก่าหรือปุ่มที่แก้เอง: บริการที่ชำระเองใช้สิทธิอื่นไม่ได้
  const right = !service.acceptsRights ? "self" : RIGHTS[chosenRight] && service.rights.includes(chosenRight) ? chosenRight : "";
  const slots = await slotsForDate(service, date, now);
  if (!slots.includes(start)) {
    return withPrefix(slotTakenNote(), await askTime(service, right, "", date, period, now));
  }

  const startIso = toIso(date, start);
  const startMs = Date.parse(startIso);
  const event = await insertEvent({
    summary: `${PENDING_PREFIX}รอข้อมูลลูกค้า ${service.name} ไลน์ OA`,
    status: "tentative",
    colorId: CALENDAR_COLOR_PENDING,
    start: { dateTime: startIso },
    end: { dateTime: new Date(startMs + service.minutes * MINUTE_MS).toISOString() },
    extendedProperties: {
      private: {
        source: "line",
        lineUserId: userId,
        awaitingDetailsFor: userId,
        holdUntil: String(now + BOOKING_HOLD_MINUTES * MINUTE_MS),
        service: service.name,
        ...(right ? { right } : {}),
        ...(carry.name ? { name: carry.name } : {}),
        ...(carry.phone ? { phone: carry.phone } : {}),
        ...(pick ? { pick: "1" } : {}),
        // ภาษาของลูกค้า ใช้ตอนกรอกชื่อ แจ้งผลยืนยัน และเตือนนัด
        ...(isEn() ? { lang: "en" } : {}),
      },
    },
  });

  if (await lostRace(event, startMs, service.minutes, now)) {
    await deleteEvent(event.id);
    return withPrefix(slotTakenNote(), await askTime(service, right, "", date, period, now));
  }
  await Promise.all(holds.map(({ id }) => deleteEvent(id)));

  // ชื่อและเบอร์อยู่ในคิวแล้ว ปุ่มของการ์ดถัดไปไม่ต้องพก
  return withEarly({}, () => nextHoldStep(event));
}

// ข้อความตามคู่มือการจอง v2.1 ที่เจ้าของส่งมา
const slotTakenNote = () => tr(
  "ขออภัยค่ะ เวลาที่เลือกมีผู้จองแล้ว กรุณาเลือกเวลาใหม่ค่ะ",
  "Sorry, someone has just booked that time. Please choose another time.",
);

const isHold = (event: CalendarEvent) => Boolean(event.extendedProperties?.private?.awaitingDetailsFor);

// นัดจริงของลูกค้า (ใกล้สุดที่ยังไม่ถึงเวลา) กับคิวที่กันไว้ระหว่างกรอกข้อมูลซึ่งยังไม่หมดเวลา
// ปฏิทินคืนนัดที่ยังไม่จบด้วย นัดที่เริ่มไปแล้ว (คนไข้มาทำฟันอยู่หรือเพิ่งเสร็จ) ไม่นับ คนไข้จองนัดถัดไปได้เลย
async function userEvents(userId: string, now: number): Promise<{ booking?: CalendarEvent; bookings: CalendarEvent[]; holds: CalendarEvent[] }> {
  const events = await findUserEvents("lineUserId", userId, now);
  const upcoming = (event: CalendarEvent) => !isHold(event) && Date.parse(event.start?.dateTime ?? "") > now;
  return { booking: events.find(upcoming), bookings: events.filter(upcoming), holds: events.filter(isHold) };
}

// บริการที่ปิดหรือเปลี่ยนชื่อใน Sheet ไปแล้ว นัดเดิมยังเลื่อนได้ ใช้ความยาวของนัดเดิมแทน
function serviceFromEvent(event: CalendarEvent): Service | null {
  const name = event.extendedProperties?.private?.service;
  const minutes = (Date.parse(event.end?.dateTime ?? "") - Date.parse(event.start?.dateTime ?? "")) / MINUTE_MS;
  if (!name || !(minutes > 0)) return null;
  return { name, minutes, needsDoctor: true, acceptsRights: true, rights: ALL_RIGHTS, group: "", category: "", categoryEn: "", bookingNote: "", minDaysAhead: 0, nameEn: "", groupEn: "", bookingNoteEn: "" };
}

type PrivateProps = Record<string, string | null>;

// รวมค่าที่เพิ่ง patch เข้ากับคิวที่ถืออยู่ในมือ ไม่ต้องอ่านปฏิทินซ้ำ (null คือลบค่า)
function withPrivate(event: CalendarEvent, extra: PrivateProps): CalendarEvent {
  const merged = { ...(event.extendedProperties?.private ?? {}) } as Record<string, string | null>;
  for (const [key, value] of Object.entries(extra)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return { ...event, extendedProperties: { ...event.extendedProperties, private: merged } };
}

async function updateHold(event: CalendarEvent, extra: PrivateProps): Promise<CalendarEvent> {
  await patchEvent(event.id, { extendedProperties: { private: extra } });
  return withPrivate(event, extra);
}

// วันที่เต็มพร้อมปี พ.ศ. ตามคู่มือการจอง เช่น "วันศุกร์ที่ 18 ธันวาคม 2569" / "Friday 18 December 2026"
function formatDateLong(value: string): string {
  const parts = (locale: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { timeZone: "Asia/Bangkok", ...options }).format(new Date(value));
  const year = Number(parts("en-GB", { year: "numeric" }));
  if (isEn()) return `${parts("en-GB", { weekday: "long", day: "numeric", month: "long" }).replace(",", "")} ${year}`;
  return `${parts("th-TH", { weekday: "long" })}ที่ ${parts("en-GB", { day: "numeric" })} ${parts("th-TH", { month: "long" })} ${year + 543}`;
}

const timeLine = (startIso: string) => tr(`เวลา ${formatTime(startIso)} น.`, formatTime(startIso));

// ขอชื่อและเบอร์เป็นการ์ดแบบที่เจ้าของส่งมา (ตัด "เจ้าหน้าที่จะบันทึกการนัดหมาย" ออกตามที่สั่ง)
function detailsPrompt(startIso: string): Message {
  return detailsCard(formatDateLong(startIso), timeLine(startIso));
}

// เบอร์ที่แสดงให้ลูกค้าเห็นปิดตัวกลางไว้ เช่น 08X-XXX-5678
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (/^0\d{8,9}$/.test(digits)) return `${digits.slice(0, 2)}X-XXX-${digits.slice(-4)}`;
  return `${phone.startsWith("+") ? "+" : ""}XXX-XXX-${digits.slice(-4)}`;
}

// คนไข้ที่บัญชี LINE นี้เคยจองให้ (ตัวเอง ลูก คู่สมรส ครอบครัว) ล่าสุดก่อน
// ใช้เฉพาะนัดที่แอดมินยืนยันแล้ว (คู่มือการจอง v2.1: แสดงเฉพาะรายชื่อที่คลินิกตรวจสอบแล้ว) คำขอที่ยังรอไม่นับ
// ลูกค้าเปลี่ยนเบอร์ในคำขอใหม่ เบอร์ที่จำไว้ยังเป็นเบอร์เดิมจนกว่าแอดมินยืนยันนัดนั้น
// ชื่อซ้ำใช้เบอร์ของนัดล่าสุด ไม่ลบหรือแก้นัดเก่า ข้อมูลนี้แสดงเฉพาะบัญชี LINE ที่จองเอง
const HISTORY_DAYS = 730;
const MAX_PATIENTS = 6;
type Patient = { name: string; phone: string };

async function knownPatients(userId: string, now: number): Promise<Patient[]> {
  const events = await listEvents({
    privateExtendedProperty: `lineUserId=${userId}`,
    timeMin: new Date(now - HISTORY_DAYS * DAY_MS).toISOString(),
  });
  const patients: Patient[] = [];
  const seen = new Set<string>();
  const latestFirst = events
    .filter((event) => event.status === "confirmed" && !isHold(event))
    .sort((a, b) => Date.parse(b.start?.dateTime ?? "") - Date.parse(a.start?.dateTime ?? ""));
  for (const event of latestFirst) {
    const { patientName: name, patientPhone: phone } = event.extendedProperties?.private ?? {};
    if (!name || !phone || seen.has(nameKey(name))) continue;
    seen.add(nameKey(name));
    patients.push({ name, phone });
  }
  return patients.slice(0, MAX_PATIENTS);
}

// การ์ดยืนยันเก่าที่ข้อมูลเปลี่ยนไปแล้ว (กดแก้ไขหรือเลือกคนอื่น) กดยืนยันไม่ได้ บอทส่งการ์ดล่าสุดให้แทน
const detailsKey = (props: Record<string, string | null | undefined>) => `${(props.phone ?? "").slice(-4)}${(props.name ?? "").length}`;

const cancelBookingButton = (): ChoiceButton => ({
  label: tr("ยกเลิกการจอง", "Cancel booking"),
  data: "",
  displayText: tr("ยกเลิก", "cancel"),
  message: true,
  secondary: true,
});

function confirmCard(event: CalendarEvent): Message {
  const props = event.extendedProperties?.private ?? {};
  const start = event.start?.dateTime ?? "";
  const e = event.id;
  const button = (th: string, en: string, data: Record<string, string>, secondary = true): ChoiceButton => ({
    label: tr(th, en),
    data: postbackData(data),
    displayText: tr(th, en),
    secondary,
  });
  return confirmDetailsCard(formatDateLong(start), timeLine(start), props.name ?? "", maskPhone(props.phone ?? ""), [
    button("ใช่ ยืนยันข้อมูล", "Yes, confirm", { a: "hc", e, k: detailsKey(props) }, false),
    button("แก้ไขข้อมูล", "Edit details", { a: "he", e }),
    button("จองให้บุคคลอื่น", "Book for someone else", { a: "ho", e }),
    button("ยกเลิกการจอง", "Cancel booking", { a: "hx", e }),
  ]);
}

// ข้อความตามคู่มือการจอง v2.1 ที่เจ้าของส่งมา
const askName = () => choiceCard(
  tr("ขอชื่อ–นามสกุลของผู้เข้ารับการรักษาด้วยค่ะ", "May we have the patient's full name, please?"),
  [cancelBookingButton()],
);

const askPhone = (editing: boolean) => choiceCard(
  editing
    ? tr("ขอเบอร์โทรศัพท์ใหม่สำหรับติดต่อนัดครั้งนี้ค่ะ", "Please type the new phone number for this appointment.")
    : tr("ขอเบอร์โทรศัพท์สำหรับติดต่อนัดหมายด้วยค่ะ", "May we have a phone number to contact you about this appointment?"),
  [cancelBookingButton()],
);

// ลูกค้าพิมพ์มาสองเบอร์ ให้เลือกเบอร์ที่ใช้ติดต่อนัดนี้ ปุ่มแสดงเฉพาะเลขท้าย (คู่มือการจอง v2.1)
// เบอร์เก็บไว้ใน private phones ของคิว ปุ่มส่งแค่ลำดับ (a=hq) เลขท้ายซ้ำกันแสดง 6 หลัก
function askWhichPhone(eventId: string, phones: string[]): Message {
  const digits = (phone: string) => phone.replace(/\D/g, "");
  const tail = phones.some((a, i) => phones.some((b, j) => i !== j && digits(a).slice(-4) === digits(b).slice(-4))) ? 6 : 4;
  return choiceCard(
    tr("ต้องการใช้เบอร์ไหนสำหรับติดต่อนัดหมายคะ", "Which phone number should we use for this appointment?"),
    [
      ...phones.map((phone, i): ChoiceButton => {
        const shown = tr(`เบอร์ลงท้าย ${digits(phone).slice(-tail)}`, `Number ending ${digits(phone).slice(-tail)}`);
        return { label: shown, data: postbackData({ a: "hq", e: eventId, i: String(i) }), displayText: shown };
      }),
      cancelBookingButton(),
    ],
  );
}

// ชื่อที่พิมพ์ไม่ตรงกับชื่อบนการ์ดยืนยัน: แก้ชื่อของคนเดิม (เบอร์เดิม) หรือจองให้อีกคน (ขอเบอร์ใหม่)
function nameMismatchCard(eventId: string, oldName: string, newName: string): Message {
  const button = (th: string, en: string, m: string, secondary = false): ChoiceButton =>
    ({ label: tr(th, en), data: postbackData({ a: "hn", e: eventId, m }), displayText: tr(th, en), secondary });
  return choiceCard(
    tr(
      `ชื่อ${politeName(newName)}ไม่ตรงกับข้อมูลเดิม (${politeName(oldName)}) ต้องการแก้ชื่อ หรือจองให้อีกคนคะ`,
      `${newName} doesn't match the details we have (${oldName}). Do you want to correct the name, or book for another person?`,
    ),
    [
      button("แก้ชื่อ (คนเดิม)", "Correct the name", "fix"),
      button("จองให้อีกคน", "Book for another person", "new"),
      button("ยกเลิกการจอง", "Cancel booking", "x", true),
    ],
  );
}

const staleCardNote = () => tr("ข้อมูลมีการเปลี่ยนแปลง กรุณาตรวจสอบการ์ดล่าสุดค่ะ", "The details have changed. Please check the latest card.");

// การ์ดเลือกว่าครั้งนี้จองให้ใคร: คนไข้ที่บัญชีนี้เคยจองให้ (ยกเว้นคนที่มีนัดรออยู่แล้วและคนที่ exclude) + เพิ่มคนใหม่ + ยกเลิก
// ไม่มีใครให้เลือกคืน null
async function patientChooser(event: CalendarEvent, exclude = ""): Promise<Message | null> {
  const props = event.extendedProperties?.private ?? {};
  const userId = props.lineUserId ?? "";
  const now = Date.now();
  const [patients, bookings] = await Promise.all([knownPatients(userId, now), upcomingBookings(userId, now)]);
  const booked = new Set(bookings.map((booking) => nameKey(booking.extendedProperties?.private?.patientName ?? "")));
  const people = patients
    .map((patient, i) => ({ ...patient, i }))
    .filter(({ name }) => !booked.has(nameKey(name)) && nameKey(name) !== nameKey(exclude));
  if (people.length === 0) return null;
  const start = event.start?.dateTime ?? "";
  const addLabel = tr("+ เพิ่มผู้เข้ารับการรักษา", "+ Add another patient");
  return pickPatientCard(
    formatDateLong(start),
    timeLine(start),
    tr("ครั้งนี้ต้องการจองให้ใครคะ", "Who is this appointment for?"),
    people.map(({ name, i }) => ({
      label: politeName(name),
      data: postbackData({ a: "hp", e: event.id, i: String(i) }),
      displayText: politeName(name),
    })),
    [
      { label: addLabel, data: postbackData({ a: "hp", e: event.id, i: "new" }), displayText: addLabel, secondary: true },
      { label: tr("ยกเลิกการจอง", "Cancel booking"), data: postbackData({ a: "hx", e: event.id }), displayText: tr("ยกเลิกการจอง", "Cancel booking"), secondary: true },
    ],
  );
}

// ขั้นที่ยังขาดของคิวที่กันไว้ ตามลำดับ: สิทธิ → เลือกคน (บัญชีที่จองให้หลายคน) → ชื่อและเบอร์ (ถามเฉพาะที่ขาด) → การ์ดยืนยันข้อมูล
// ไม่ถามว่าเคยมาไหม (เจ้าของสั่ง 2026-12) เจ้าหน้าที่ตรวจประวัติเอง
async function nextHoldStep(event: CalendarEvent): Promise<Message> {
  const props = event.extendedProperties?.private ?? {};
  const start = event.start?.dateTime ?? "";
  if (!RIGHTS[props.right ?? ""]) return rightsCard(event.id, formatWhen(start), await rightsForHold(props));
  if (props.pick && !props.name && !props.phone) {
    const chooser = await patientChooser(event);
    if (chooser) return chooser;
  }
  if (props.editing === "name" || (props.phone && !props.name)) return askName();
  if (props.editing === "phone" || (props.name && !props.phone)) return askPhone(props.editing === "phone");
  if (!props.name) return detailsPrompt(start);
  return confirmCard(event);
}

// สิทธิที่บริการของคิวนี้ใช้ได้ บริการที่ปิดหรือเปลี่ยนชื่อแล้วถือว่าใช้ได้ทุกสิทธิ
async function rightsForHold(props: Record<string, string | null | undefined>): Promise<string[]> {
  const service = (await getServices().catch(() => [])).find(({ name }) => name === props.service);
  return service?.rights ?? ALL_RIGHTS;
}

function coverageIn(text: string): string | undefined {
  if (/บัตรทอง|สปสช|30\s*บาท|gold card|\bucs\b/i.test(text)) return "gold";
  if (/ประกันสังคม|social security|\bsso\b/i.test(text)) return "sso";
  if (/ชำระเอง|จ่ายเอง|self[- ]?pay|pay myself/i.test(text)) return "self";
  return undefined;
}

const expiredMessage = (): Message => ({
  type: "text",
  text: tr(
    `คิวที่กันไว้หมดเวลาแล้วค่ะ พิมพ์ "จองคิว" เพื่อเลือกเวลาใหม่ได้เลยนะคะ`,
    `The time we held for you has expired. Type "book appointment" to choose a new time.`,
  ),
});

const alreadySentMessage = (): Message => ({
  type: "text",
  text: tr(
    "ส่งคำขอนัดหมายนี้แล้วค่ะ กรุณารอเจ้าหน้าที่ยืนยันนัดหมายอีกครั้งนะคะ",
    "This appointment request has already been sent. Please wait for our staff to confirm.",
  ),
});

const cancelledMessage = (): Message => ({ type: "text", text: tr("ยกเลิกการจองคิวแล้วค่ะ 🙏", "Your booking has been cancelled 🙏") });

// ตรวจคิวอีกครั้งก่อนส่งคำขอ (คิวที่หมดเวลาแล้วคนอื่นจองไปได้) ไม่นับคิวของตัวเอง
async function stillFree(event: CalendarEvent, now: number): Promise<boolean> {
  const startIso = event.start?.dateTime ?? "";
  const endIso = event.end?.dateTime ?? "";
  const startMs = Date.parse(startIso);
  const minutes = (Date.parse(endIso) - startMs) / MINUTE_MS;
  if (!(startMs > now) || !(minutes > 0)) return false;
  const events = await loadEvents(startIso, endIso, now);
  return hasCapacity(events.filter(({ id }) => id !== event.id), startMs, minutes);
}

// เวลาเต็มตอนกดยืนยัน: เก็บคิวไว้แบบไม่นับคิว (transparent) เพื่อให้คิวใหม่ใช้ชื่อและเบอร์เดิมได้ ไม่ต้องกรอกซ้ำ
// คิวนี้หมดเวลาตาม holdUntil แล้วถูกลบเหมือนคิวที่ค้างอื่น ๆ หรือถูกลบเมื่อกันคิวใหม่
async function submitHold(event: CalendarEvent): Promise<Message> {
  const now = Date.now();
  const props0 = event.extendedProperties?.private ?? {};
  const twice = (await upcomingBookings(props0.lineUserId ?? "", now)).find((booking) =>
    nameKey(booking.extendedProperties?.private?.patientName ?? "") === nameKey(props0.name ?? ""));
  if (twice) {
    const when = formatWhen(twice.start?.dateTime ?? "");
    const button = (th: string, en: string, a: string, secondary = false): ChoiceButton =>
      ({ label: tr(th, en), data: postbackData({ a, e: event.id }), displayText: tr(th, en), secondary });
    return choices(
      tr(
        `คุณ${props0.name} มีนัดอยู่แล้ว${when} ค่ะ หากต้องการเปลี่ยนเวลา พิมพ์ "เลื่อนนัด" ได้เลยนะคะ`,
        `${props0.name} already has an appointment on ${when}. To change it, type "reschedule".`,
      ),
      [button("จองให้บุคคลอื่น", "Book for someone else", "ho"), button("ยกเลิกการจอง", "Cancel booking", "hx", true)],
    );
  }
  if (await stillFree(event, now)) return completeBooking(event);
  await patchEvent(event.id, { transparency: "transparent" });
  const props = event.extendedProperties?.private ?? {};
  const start = event.start?.dateTime ?? "";
  const startMs = Date.parse(start);
  const service =
    (await getServices()).find(({ name }) => name === props.service) ?? serviceFromEvent(event);
  if (!service) return { type: "text", text: slotTakenNote() };
  const right = RIGHTS[props.right ?? ""] ? props.right ?? "" : "";
  return withPrefix(slotTakenNote(), await askTime(service, right, "", dateAt(startMs, 0), periodOf(minutesOfDay(startMs)), now));
}

const HOLD_ACTIONS = new Set(["hr", "hv", "hc", "he", "hf", "ho", "hp", "hx", "hq", "hn"]);

// ปุ่มบนการ์ดของคิวที่กันไว้ ใช้ได้เฉพาะเจ้าของคิวที่ยังไม่หมดเวลา ปุ่มของการ์ดเก่าหรือคิวที่ยกเลิกแล้วไม่ทำอะไร
// hr สิทธิ, hv เคยมาไหม (การ์ดเก่า), hc ยืนยันข้อมูล, he แก้ไข, hf แก้ช่องไหน, ho จองให้คนอื่น, hp เลือกคนไข้, hx ยกเลิก
// hq เลือกหนึ่งในสองเบอร์, hn ชื่อไม่ตรงกับข้อมูลเดิม (แก้ชื่อหรือจองให้อีกคน)
async function answerHold(action: string, params: URLSearchParams, userId: string): Promise<Message> {
  const now = Date.now();
  let event = await getEvent(params.get("e") ?? "");
  const props = event?.extendedProperties?.private ?? {};
  if (!event || event.status === "cancelled") return expiredMessage();
  // กดซ้ำหลังส่งคำขอแล้ว หรือกดปุ่มบนการ์ดยืนยันเก่า
  if (!isHold(event) && props.lineUserId === userId && props.patientName) return alreadySentMessage();
  if (props.awaitingDetailsFor !== userId) return expiredMessage();
  if (isExpiredHold(event, now)) {
    // กดยืนยันช้าเกินเวลากันคิว: กันคิวต่อ แล้ว submitHold ตรวจว่ายังว่างไหม
    if (action !== "hc") return expiredMessage();
    event = await updateHold(event, { holdUntil: String(now + BOOKING_HOLD_MINUTES * MINUTE_MS) });
  }

  const right = params.get("r") ?? "";
  if (action === "hr" && RIGHTS[right] && (await rightsForHold(props)).includes(right)) {
    return nextHoldStep(await updateHold(event, { right }));
  }
  if (action === "hc") {
    // การ์ดยืนยันเก่า (กดแก้ไขหรือเลือกคนอื่นไปแล้ว) บอกลูกค้าแล้วส่งการ์ดล่าสุด (คู่มือการจอง v2.1)
    if (params.get("k") !== detailsKey(props)) return withPrefix(staleCardNote(), await nextHoldStep(event));
    if (!props.name || !props.phone || !RIGHTS[props.right ?? ""]) return nextHoldStep(event);
    return submitHold(event);
  }
  if (action === "hx") {
    await deleteEvent(event.id);
    return cancelledMessage();
  }
  if (action === "he") {
    const field = (th: string, en: string, f: string): ChoiceButton => ({
      label: tr(th, en),
      data: postbackData({ a: "hf", e: event.id, f }),
      displayText: tr(th, en),
    });
    return choiceCard(tr("ต้องการแก้ไขข้อมูลส่วนไหนคะ", "Which detail would you like to change?"), [
      field("ชื่อ–นามสกุล", "Full name", "name"),
      field("เบอร์โทรศัพท์", "Phone number", "phone"),
    ]);
  }
  // เลือกหนึ่งในสองเบอร์ที่พิมพ์มา
  if (action === "hq") {
    const phone = (props.phones ?? "").split(",")[Number(params.get("i"))];
    if (phone) return nextHoldStep(await updateHold(event, { phone, phones: null, editing: null }));
  }
  // ชื่อไม่ตรงกับข้อมูลเดิม: fix แก้ชื่อของคนเดิม (เบอร์เดิม) new จองให้อีกคน (ไม่ใช้เบอร์เดิม ขอเบอร์ใหม่)
  if (action === "hn" && props.altName) {
    const m = params.get("m");
    if (m === "x") {
      await deleteEvent(event.id);
      return cancelledMessage();
    }
    if (m === "fix") return nextHoldStep(await updateHold(event, { name: props.altName, altName: null, editing: null }));
    if (m === "new") return nextHoldStep(await updateHold(event, { name: props.altName, phone: null, altName: null, editing: null, pick: null }));
  }
  if (action === "hf") {
    const f = params.get("f");
    if (f === "name" || f === "phone") return nextHoldStep(await updateHold(event, { editing: f }));
  }
  if (action === "ho" || action === "hp") {
    const pick = params.get("i") ?? "";
    if (action === "hp" && /^\d+$/.test(pick)) {
      const chosen = (await knownPatients(userId, now))[Number(pick)];
      if (chosen) return nextHoldStep(await updateHold(event, { name: chosen.name, phone: chosen.phone, editing: null, pick: null }));
    }
    // เพิ่มคนใหม่: ไม่ลบหรือแก้คนไข้เดิม แค่ล้างชื่อและเบอร์ของคิวนี้แล้วขอข้อมูลใหม่
    const clear = () => updateHold(event, { name: null, phone: null, editing: null, pick: null });
    if (action === "hp" && pick === "new") return nextHoldStep(await clear());
    const chooser = await patientChooser(event, props.name ?? "");
    return chooser ?? nextHoldStep(await clear());
  }
  return nextHoldStep(event);
}

// การ์ดคำขอในกลุ่มแอดมิน หน้าตาเดียวกันทั้ง Telegram และ LINE
function requestNotice(
  title: string,
  summary: string,
  when: string,
  actions: [AdminCardAction, AdminCardAction],
  note = BOOKING_CARD_NOTE,
): AdminNotice {
  return {
    text: `${title}\n${summary}\n${when}${note ? `\n\n${note}` : ""}`,
    buttons: actions,
    line: [bookingRequestCard(summary, when, actions, { title, note })],
  };
}

// เบอร์ไทย 0xxxxxxxxx หรือเบอร์ต่างประเทศที่ขึ้นต้นด้วย + (ลูกค้าต่างชาติ) rest คือข้อความที่เหลือ
// ทุกเบอร์ในข้อความ (ไม่ซ้ำ) ลูกค้าบางคนพิมพ์มาสองเบอร์ บอทถามว่าจะใช้เบอร์ไหน
export function phonesIn(text: string): { phones: string[]; rest: string } {
  const clean = text.replace(/\s+/g, " ").trim();
  let matches = [...clean.matchAll(/(?<!\d)0\d(?:[ -]?\d){7,8}(?!\d)/g)].map((m) => m[0]);
  if (matches.length === 0) matches = [...clean.matchAll(/\+\d(?:[ -]?\d){7,14}(?!\d)/g)].map((m) => m[0]);
  const phones = [...new Set(matches.map((m) => (m.startsWith("+") ? `+${m.replace(/\D/g, "")}` : m.replace(/\D/g, ""))))];
  return { phones, rest: matches.reduce((rest, m) => rest.replace(m, " "), clean) };
}

function phoneIn(text: string): { phone: string; rest: string } | null {
  const { phones, rest } = phonesIn(text);
  return phones.length > 0 ? { phone: phones[0], rest } : null;
}

// ข้อความที่ไม่ใช่ชื่อ: คำถาม คำตอบรับ หรือคำสั่ง ใช้กรองเมื่อลูกค้าพิมพ์ชื่ออย่างเดียว (ไม่มีเบอร์มาด้วย)
const NOT_A_NAME =
  /[?？!]|ไหม|มั้ย|อะไร|ยังไง|อย่างไร|เท่าไ|ทำไม|เมื่อไ|จอง|นัด|ยกเลิก|ราคา|สวัสดี|ขอบคุณ|โอเค|^(?:ok|okay|yes|no|hi|hello|thanks?|thank you|ใช่|ไม่|ได้|ค่ะ|ครับ|คะ|จ้า|จ้ะ)$/i;

function nameIn(text: string, strict: boolean): string | null {
  // ลูกค้าอาจพิมพ์สิทธิมาพร้อมชื่อ เช่น "ประกันสังคม สมใจ ทดสอบ 08…" (coverageIn อ่านสิทธิแยกไว้แล้ว)
  const name = text
    .replace(/เบอร์(?:โทร(?:ศัพท์)?)?|ชื่อ(?:[-–\s]*นามสกุล)?|สิทธิ(?:บัตรทอง)?|บัตรทอง|สปสช\.?|ประกันสังคม|ชำระเอง|จ่ายเอง/g, " ")
    .replace(/\b(?:name|phone|tel|mobile|gold card|social security|self[- ]?pay)\b:?/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*(?:นะคะ|นะครับ|ค่ะ|ครับ|คะ)$/, "")
    .trim()
    .slice(0, MAX_NAME_LENGTH);
  if (!name) return null;
  if (strict && (name.length < 2 || /\d/.test(name) || NOT_A_NAME.test(name))) return null;
  return name;
}

async function completeBooking(event: CalendarEvent): Promise<Message> {
  const props = event.extendedProperties?.private ?? {};
  const service = props.service ?? "";
  const right = RIGHTS[props.right ?? ""]?.summary ?? "";
  const name = props.name ?? "";
  const phone = props.phone ?? "";
  // DN ช่วยให้หาชาร์ตได้เร็ว ขึ้นเฉพาะในปฏิทินและกลุ่มแอดมิน ไม่ส่งให้ลูกค้า
  const dn = await findDn(name, phone);
  const summary = `${dn ? `${dn} ` : ""}${name} ${phone} ${service} ${right} ไลน์ OA`;

  // เก็บชื่อและเบอร์ของคนไข้ไว้ในนัด (ค่าส่วนตัว) ครั้งหน้าบัญชีนี้จองได้โดยไม่ต้องพิมพ์ใหม่
  await patchEvent(event.id, {
    summary: `${PENDING_PREFIX}${summary}`,
    extendedProperties: {
      private: {
        awaitingDetailsFor: null, holdUntil: null, name: null, phone: null, dn: null, visit: null, editing: null,
        pick: null, phones: null, altName: null,
        patientName: name, patientPhone: phone,
      },
    },
  });

  const start = event.start?.dateTime ?? "";
  // ส่งไม่สำเร็จก็ไม่เป็นไร นัดอยู่ใน Calendar แล้ว ทีมยังเห็นจากปฏิทินได้
  // การ์ดแอดมินเป็นภาษาไทยเสมอ 🇬🇧 บอกว่าลูกค้าใช้ภาษาอังกฤษ ควรติดต่อกลับเป็นภาษาอังกฤษ
  const title = `🗓️ คำขอนัดใหม่${props.lang === "en" ? " 🇬🇧" : ""}`;
  await sendToAdmin(requestNotice(title, summary, formatWhenTh(start), bookingActions(event.id)), "booking_notify_failed");

  console.log(JSON.stringify({ tag: "booking_created" }));
  // ข้อความเฉพาะบริการจากคอลัมน์ booking_note อ่านไม่ได้ก็ส่งข้อความปกติ นัดบันทึกไปแล้ว
  const row = (await getServices().catch(() => [])).find(({ name: rowName }) => rowName === service);
  const note = isEn() ? row?.bookingNoteEn : row?.bookingNote;
  // "ได้รับคำขอ" แยกจาก "ยืนยันนัดแล้ว" ตามคู่มือการจอง v2.1 ที่เจ้าของส่งมา
  return {
    type: "text",
    text: tr(
      `ได้รับคำขอนัดหมายแล้วค่ะ\nคุณ${name} • ${formatDateLong(start)} ${timeLine(start)}\nกรุณารอเจ้าหน้าที่ยืนยันนัดหมายอีกครั้งนะคะ`,
      `We've received your appointment request.\n${name} • ${formatDateLong(start)} at ${timeLine(start)}\nPlease wait for our staff to confirm your appointment.`,
    ) + (note ? `\n\n${note}` : ""),
  };
}

const CONFIRM_WORDS = /^(?:ใช่|ยืนยัน|ถูกต้อง|ok|okay|โอเค|yes|confirm|correct)(?:\s|ค่ะ|ครับ|คะ|ข้อมูล|แล้ว|$)/i;

// คืน null ถ้าลูกค้าไม่ได้อยู่ระหว่างกรอกข้อมูล เพื่อให้ตอบจาก FAQ ตามปกติ
export async function handleBookingDetails(userId: string | undefined, text: string): Promise<Message | null> {
  if (!userId) return null;
  try {
    const [event] = await findUserEvents("awaitingDetailsFor", userId, Date.now());
    if (!event) return null;
    // ตอบภาษาเดียวกับตอนกันคิว แม้ลูกค้าพิมพ์ชื่อเป็นอักษรไทย
    const props = event.extendedProperties?.private ?? {};
    return await withLang(props.lang === "en" ? "en" : currentLang(), async (): Promise<Message> => {
      const trimmed = text.trim();
      if (/^(?:ยกเลิก(?:การจอง)?|cancel(?: booking)?)$/i.test(trimmed)) {
        await deleteEvent(event.id);
        return cancelledMessage();
      }

      // ลูกค้าพิมพ์คำตอบแทนการกดปุ่มได้ทุกขั้น เช่น "ประกันสังคม" "ใช่ค่ะ" หรือส่งชื่อกับเบอร์แยกข้อความ
      let current = event;
      const coverage = coverageIn(text);
      if (coverage && !RIGHTS[props.right ?? ""] && (await rightsForHold(props)).includes(coverage)) {
        current = await updateHold(current, { right: coverage });
      }
      const hasRight = Boolean(RIGHTS[current.extendedProperties?.private?.right ?? ""]);
      const { phones, rest } = phonesIn(text);
      // สองเบอร์: เก็บชื่อที่มาด้วยไว้ก่อน แล้วถามว่าจะใช้เบอร์ไหน (คู่มือการจอง v2.1)
      if (phones.length > 1 && hasRight) {
        const typed = props.editing === "phone" ? null : nameIn(rest, false);
        const choicesOf = phones.slice(0, MAX_QUICK_REPLIES - 1);
        current = await updateHold(current, {
          phones: choicesOf.join(","),
          ...(typed ? { name: typed, editing: null, pick: null } : {}),
        });
        return askWhichPhone(current.id, choicesOf);
      }
      const found = phoneIn(text);
      // ชื่ออย่างเดียวรับเมื่อถึงขั้นขอข้อมูลแล้ว และกรองคำถามหรือคำตอบรับออก
      const name = nameIn(found ? found.rest : text, !found);

      // การ์ดยืนยันมีชื่อและเบอร์อยู่แล้ว ลูกค้าพิมพ์ชื่อ–นามสกุลอื่นมา (คู่มือการจอง v2.1 "ข้อมูลไม่ตรงกัน")
      // ชื่อของคนไข้ที่บัญชีนี้เคยจองให้: เปลี่ยนเป็นคนนั้นพร้อมเบอร์ของเขา ชื่อใหม่: ถามว่าแก้ชื่อหรือจองให้อีกคน
      // ไม่เอาเบอร์เดิมไปผูกกับชื่อใหม่เอง รับเฉพาะชื่อที่มีนามสกุล (มีช่องว่าง) กันข้อความสั้นอื่น ๆ
      if (!props.editing && props.name && props.phone && !found && hasRight && name && /\S\s+\S/.test(name)
        && nameKey(name) !== nameKey(props.name)) {
        const known = (await knownPatients(userId, Date.now())).find((patient) => nameKey(patient.name) === nameKey(name));
        if (known) return await nextHoldStep(await updateHold(current, { name: known.name, phone: known.phone, altName: null }));
        await updateHold(current, { altName: name });
        return nameMismatchCard(current.id, props.name, name);
      }

      if (props.editing === "phone") {
        if (found) current = await updateHold(current, { phone: found.phone, editing: null });
      } else if (props.editing === "name") {
        if (name && !found) current = await updateHold(current, { name, editing: null });
      } else if (props.name && props.phone && !found && hasRight && CONFIRM_WORDS.test(trimmed)) {
        return await submitHold(current);
      } else {
        const patch: PrivateProps = {};
        if (found) patch.phone = found.phone;
        if (name && (found || (hasRight && !props.name))) patch.name = name;
        // พิมพ์ชื่อคนไข้ที่บัญชีนี้เคยจองให้ (แทนการกดเลือก) ใช้เบอร์ที่คลินิกยืนยันแล้ว
        if (patch.name && !patch.phone && !props.phone) {
          const known = (await knownPatients(userId, Date.now())).find((patient) => nameKey(patient.name) === nameKey(patch.name ?? ""));
          if (known) patch.phone = known.phone;
        }
        if (Object.keys(patch).length > 0) current = await updateHold(current, props.pick ? { ...patch, pick: null } : patch);
      }
      if (current !== event) return await nextHoldStep(current);

      if (!hasRight || props.name || props.phone || props.editing) return await nextHoldStep(event);
      return {
        type: "text",
        text: tr(
          `รบกวนพิมพ์ชื่อ-นามสกุล และเบอร์โทรในข้อความเดียวนะคะ เช่น สมชาย ใจดี 0812345678 หากไม่ต้องการจองแล้ว พิมพ์ "ยกเลิก" ได้เลยค่ะ`,
          `Please type the patient's full name and phone number in one message, e.g. John Smith 0812345678. To stop booking, type "cancel".`,
        ),
      };
    });
  } catch (err) {
    logBookingError(err);
    return null;
  }
}

// ระบบขัดข้อง: ลูกค้าไม่ได้รับข้อความ แอดมินได้รับแจ้งแทน
async function failSilently(err: unknown, userId: string | undefined, message: string): Promise<null> {
  logBookingError(err);
  const reason = err instanceof NoServicesError ? "ระบบขัดข้อง (ไม่มีบริการในแท็บบริการ)" : "ระบบขัดข้อง (จองคิว)";
  await notifyAdmin(userId, reason, message);
  return null;
}

// เริ่ม flow จอง ถ้าลูกค้าบอกบริการ สิทธิ วัน หรือเวลามาแล้ว ข้ามขั้นนั้นไป
// คืน null เมื่อระบบขัดข้อง (แจ้งแอดมินแล้ว)
export async function startBooking(userId: string | undefined, text: string, slots: Slots = {}): Promise<Message | null> {
  if (!userId) return null;
  // "จองขูดหินปูน สมชาย ใจดี 0812345678": เบอร์อ่านจากข้อความเอง ชื่อจาก Gemini (slots.name) พกไปจนกันคิว
  // พิมพ์มาสองเบอร์ไม่พกเบอร์ ให้ถามตอนกรอกข้อมูล
  const { phones } = phonesIn(text);
  const name = slots.name ? nameIn(slots.name, true) : null;
  const early: EarlyDetails = {
    ...(name ? { name: name.slice(0, EARLY_NAME_LENGTH) } : {}),
    ...(phones.length === 1 ? { phone: phones[0] } : {}),
    ...(bookingForSomeoneElse(text) ? { ask: true } : {}),
  };
  return withEarly(early, () => beginBooking(userId, text, slots));
}

async function beginBooking(userId: string, text: string, slots: Slots): Promise<Message | null> {
  try {
    const now = Date.now();
    // คิวที่ยังกรอกไม่เสร็จไม่กันการเริ่มจองใหม่ คิวเก่าถูกลบตอนกันคิวใหม่
    const { booking } = await userEvents(userId, now);
    const prefill = prefillFromSlots(slots, now, text);
    if (booking) return existingBookingMessage(booking, prefill);

    const services = await getServices();
    // ชื่อกลุ่มตรงพอดีมาก่อน ไม่อย่างนั้น "ครอบฟัน / ทำฟันปลอม" จะไปตรงบางส่วนกับบริการ "ครอบฟัน"
    const groupNames = [...new Set(services.map((s) => s.group).filter(Boolean))];
    const exactGroup = slots.service ? groupNames.find((name) => nameKey(name) === nameKey(slots.service ?? "")) : undefined;
    if (exactGroup) return await askGroup(exactGroup, prefill, now);
    const service = matchService(services, slots.service);
    if (service) return await continueAfterService(service, prefill, userId, now);
    // ลูกค้าพูดถึงทั้งหมวด เช่น "อยากทำฟันปลอม" ให้เลือกบริการในหมวดนั้น
    const group = matchService(groupNames.map((name) => ({ ...services[0], name })), slots.service);
    if (group) return await askGroup(group.name, prefill, now);
    if (prefill.date && services.length > 0) return await askServiceForDate(services, prefill, prefill.date, now);
    return await askService(prefill);
  } catch (err) {
    return failSilently(err, userId, text);
  }
}

function pendingRescheduleMessage(event: CalendarEvent): Message {
  return {
    type: "text",
    text: tr(
      `คุณลูกค้ามีคำขอเลื่อนนัดเป็น${formatWhen(event.start?.dateTime ?? "")} รอแอดมินยืนยันอยู่ค่ะ หากต้องการเปลี่ยนแปลง โทร ${CLINIC_PHONE} ได้เลยนะคะ`,
      `You have a request to move your appointment to ${formatWhen(event.start?.dateTime ?? "")} waiting for staff to confirm. To change it, call ${CLINIC_PHONE}.`,
    ),
  };
}

// นัดที่ลูกค้าจองผ่าน LINE และยังไม่ถึงเวลา ไม่รวมคิวที่กันไว้ระหว่างกรอกชื่อ
async function upcomingBookings(userId: string, now: number): Promise<CalendarEvent[]> {
  return (await findUserEvents("lineUserId", userId, now))
    .filter((event) =>
      !event.extendedProperties?.private?.awaitingDetailsFor && Date.parse(event.start?.dateTime ?? "") > now)
    .sort((a, b) => Date.parse(a.start?.dateTime ?? "") - Date.parse(b.start?.dateTime ?? ""));
}

// ลูกค้าเลือกวันเวลาใหม่เอง ใช้บริการ สิทธิ และชื่อจากนัดเดิม นัดเดิมอยู่จนกว่าแอดมินยืนยันนัดใหม่
// คืน null เมื่อไม่พบนัดที่จองผ่าน LINE หรือระบบขัดข้อง ให้ผู้เรียกส่งต่อแอดมินแบบเดิม
// นัดที่ยังเลื่อนหรือยกเลิกได้: ไม่ใช่คำขอเลื่อนที่รอแอดมิน ไม่มีคำขอเลื่อนค้างอยู่ และไม่ได้ขอยกเลิกไว้
function changeable(bookings: CalendarEvent[]): CalendarEvent[] {
  const replaced = new Set(bookings.map((event) => event.extendedProperties?.private?.replaces).filter(Boolean));
  return bookings.filter((event) => {
    const props = event.extendedProperties?.private ?? {};
    return !props.replaces && !props.cancelRequested && !replaced.has(event.id);
  });
}

// หลายนัด: ให้เลือกก่อนว่าหมายถึงนัดไหน ปุ่มบอกวันเวลาและชื่อคนไข้ (นัดเก่าที่ไม่ได้เก็บชื่อใช้ชื่อบริการ)
function pickBookingCard(question: string, bookings: CalendarEvent[], action: string): Message {
  return choices(question, bookings.slice(0, MAX_QUICK_REPLIES).map((event) => {
    const start = event.start?.dateTime ?? "";
    const props = event.extendedProperties?.private ?? {};
    const who = props.patientName ? tr(`คุณ${props.patientName}`, props.patientName) : props.service ?? "";
    const text = `${shortDate(start)} ${formatTime(start)} ${who}`;
    return { label: text, data: postbackData({ a: action, e: event.id }), displayText: text };
  }));
}

export async function startReschedule(userId: string | undefined, pickedId = ""): Promise<Message | null> {
  if (!userId) return null;
  try {
    const now = Date.now();
    const bookings = await upcomingBookings(userId, now);
    const open = changeable(bookings);
    if (open.length > 1 && !pickedId) {
      return pickBookingCard(tr("ต้องการเลื่อนนัดไหนคะ", "Which appointment would you like to move?"), open, "rs");
    }
    const original = pickedId ? open.find(({ id }) => id === pickedId) : open[0];
    // ปุ่มบนการ์ดเลือกนัดเก่า: นัดนั้นถูกเลื่อน ยกเลิก หรือผ่านไปแล้ว
    if (pickedId && !original) {
      return { type: "text", text: tr(`ไม่พบนัดนี้ค่ะ กรุณาโทร ${CLINIC_PHONE} นะคะ 🙏`, `We couldn't find this appointment. Please call ${CLINIC_PHONE} 🙏`) };
    }
    if (!original) {
      const pending = bookings.find((event) => event.extendedProperties?.private?.replaces);
      if (pending) return pendingRescheduleMessage(pending);
      const cancelling = bookings.find((event) => event.extendedProperties?.private?.cancelRequested);
      if (cancelling) return pendingCancelMessage(cancelling);
      // ยังไม่มีนัดจริง มีแค่คิวที่กันไว้ระหว่างกรอกข้อมูล: ปล่อยคิวนั้นแล้วให้เลือกวันใหม่ของบริการเดิม
      return await restartHold(userId, now);
    }
    const props = original.extendedProperties?.private ?? {};
    const service = (await getServices()).find(({ name }) => name === props.service) ?? serviceFromEvent(original);
    if (!service) return null;

    const when = formatWhen(original.start?.dateTime ?? "");
    return withPrefix(
      tr(
        `นัดเดิมของคุณคือ${when} ค่ะ เลือกวันใหม่ได้เลยนะคะ หากต้องการให้แอดมินช่วย พิมพ์ "ขอแอดมิน" ได้เลยค่ะ`,
        `Your current appointment is ${when}. Choose a new day below. If you need help, type "talk to staff".`,
      ),
      await askDate(service, props.right ?? "", props.visit ?? "", now, "", original.id),
    );
  } catch (err) {
    logBookingError(err);
    return null;
  }
}

// คืน null เมื่อไม่มีคิวค้าง ให้ผู้เรียกส่งต่อแอดมินแบบเดิม
async function restartHold(userId: string, now: number): Promise<Message | null> {
  const { holds } = await userEvents(userId, now);
  const [hold] = holds;
  if (!hold) return null;
  const props = hold.extendedProperties?.private ?? {};
  const service = (await getServices()).find(({ name }) => name === props.service) ?? serviceFromEvent(hold);
  await Promise.all(holds.map(({ id }) => deleteEvent(id)));
  const when = formatWhen(hold.start?.dateTime ?? "");
  if (!service) {
    return withPrefix(tr(`ยกเลิกคิว${when} ที่ยังจองไม่เสร็จให้แล้วค่ะ`, `We've released the unfinished booking for ${when}.`), await askService());
  }
  return withPrefix(
    tr(`ยกเลิกคิว${when} ที่ยังจองไม่เสร็จให้แล้วค่ะ เลือกวันใหม่ได้เลยนะคะ`, `We've released the unfinished booking for ${when}. Choose a new day below.`),
    await askDate(service, RIGHTS[props.right ?? ""] ? props.right ?? "" : "", "", now),
  );
}

// ข้อความถึงลูกค้าที่ส่งจากฝั่งแอดมินหรือ cron ใช้ภาษาที่ลูกค้าจองไว้
function inEventLang<T>(event: CalendarEvent, fn: () => T): T {
  return withLang(parseLang(event.extendedProperties?.private?.lang), fn);
}

const cleanTitle = (summary: string | undefined) => (summary ?? "").replace(CANCEL_PREFIX, "").replace(PENDING_PREFIX, "");

function pendingCancelMessage(event: CalendarEvent): Message {
  return {
    type: "text",
    text: tr(
      `คุณลูกค้ามีคำขอยกเลิกนัด${formatWhen(event.start?.dateTime ?? "")} รอแอดมินยืนยันอยู่ค่ะ`,
      `Your request to cancel the appointment on ${formatWhen(event.start?.dateTime ?? "")} is waiting for staff to confirm.`,
    ),
  };
}

// ถามย้ำก่อนส่งคำขอยกเลิก กันลูกค้าพิมพ์หรือกดพลาด
// คืน null เมื่อไม่พบนัดที่จองผ่าน LINE หรือระบบขัดข้อง ให้ผู้เรียกส่งต่อแอดมินแบบเดิม
export async function startCancel(userId: string | undefined, pickedId = ""): Promise<Message | null> {
  if (!userId) return null;
  try {
    const now = Date.now();
    const bookings = (await upcomingBookings(userId, now)).filter((e) => !e.extendedProperties?.private?.replaces);
    const open = bookings.filter((e) => !e.extendedProperties?.private?.cancelRequested);
    if (open.length > 1 && !pickedId) {
      return pickBookingCard(tr("ต้องการยกเลิกนัดไหนคะ", "Which appointment would you like to cancel?"), open, "cq");
    }
    const event = pickedId ? open.find(({ id }) => id === pickedId) : open[0] ?? bookings[0];
    if (pickedId && !event) {
      return { type: "text", text: tr(`ไม่พบนัดนี้ค่ะ กรุณาโทร ${CLINIC_PHONE} นะคะ 🙏`, `We couldn't find this appointment. Please call ${CLINIC_PHONE} 🙏`) };
    }
    if (!event) {
      // ยังไม่มีนัดจริง มีแค่คิวที่กันไว้ระหว่างกรอกข้อมูล: ปล่อยคิวนั้นเลย ไม่ต้องรอแอดมิน
      const { holds } = await userEvents(userId, now);
      if (holds.length === 0) return null;
      await Promise.all(holds.map(({ id }) => deleteEvent(id)));
      const when = formatWhen(holds[0].start?.dateTime ?? "");
      return { type: "text", text: tr(`ยกเลิกคิว${when} ที่ยังจองไม่เสร็จให้แล้วค่ะ 🙏`, `We've released the unfinished booking for ${when} 🙏`) };
    }
    if (event.extendedProperties?.private?.cancelRequested) return pendingCancelMessage(event);
    const when = formatWhen(event.start?.dateTime ?? "");
    const yes = tr("ยกเลิกนัด", "Yes, cancel it");
    const no = tr("ไม่ยกเลิก", "No, keep it");
    return choices(tr(`ต้องการยกเลิกนัด${when} ใช่ไหมคะ`, `Do you want to cancel your appointment on ${when}?`), [
      { label: yes, data: postbackData({ a: "cancel", e: event.id }), displayText: yes },
      { label: no, data: postbackData({ a: "keep", e: event.id }), displayText: no, secondary: true },
    ]);
  } catch (err) {
    logBookingError(err);
    return null;
  }
}

// นัดยังอยู่ในปฏิทินจนแอดมินยืนยัน ชื่อนัดขึ้นต้นด้วย [ขอยกเลิก] ให้เห็นจากปฏิทิน
async function requestCancel(id: string, userId: string, keep: boolean): Promise<Message> {
  const event = await getEvent(id);
  const start = event?.start?.dateTime ?? "";
  if (
    !event ||
    event.status === "cancelled" ||
    event.extendedProperties?.private?.lineUserId !== userId ||
    Date.parse(start) <= Date.now()
  ) {
    return { type: "text", text: tr(`ไม่พบนัดนี้ค่ะ กรุณาโทร ${CLINIC_PHONE} นะคะ 🙏`, `We couldn't find this appointment. Please call ${CLINIC_PHONE} 🙏`) };
  }
  if (event.extendedProperties?.private?.cancelRequested) return pendingCancelMessage(event);
  if (keep) return { type: "text", text: tr(`นัดของคุณ${formatWhen(start)} ยังอยู่ค่ะ 😊`, `Your appointment on ${formatWhen(start)} is kept 😊`) };

  const summary = cleanTitle(event.summary);
  await patchEvent(id, {
    summary: `${CANCEL_PREFIX}${event.summary ?? ""}`,
    extendedProperties: { private: { cancelRequested: "1" } },
  });
  await sendToAdmin(
    requestNotice(`🚫 ขอยกเลิกนัด${isEn() ? " 🇬🇧" : ""}`, summary, formatWhenTh(start), [
      { label: "ยืนยันยกเลิก", data: `a=cx&e=${id}` },
      { label: "ไม่ยกเลิก", data: `a=ck&e=${id}` },
    ], ""),
    "booking_notify_failed",
  );
  console.log(JSON.stringify({ tag: "cancel_requested" }));
  return { type: "text", text: tr("ส่งคำขอยกเลิกนัดแล้วค่ะ แอดมินจะยืนยันให้อีกครั้งนะคะ 🙏", "Your cancellation request has been sent. Our staff will confirm it shortly 🙏") };
}

// ยืนยัน: ลบนัดแล้วแจ้งลูกค้า ไม่ยกเลิก: คืนชื่อนัดเดิม ไม่แจ้งลูกค้า ให้แอดมินคุยเอง
async function decideCancel(action: string, event: CalendarEvent | null, id: string): Promise<Message> {
  if (!event || event.status === "cancelled") return { type: "text", text: "นัดนี้ถูกลบหรือยกเลิกไปแล้วค่ะ" };
  if (!event.extendedProperties?.private?.cancelRequested) {
    return { type: "text", text: "คำขอยกเลิกนี้ดำเนินการไปแล้วค่ะ" };
  }
  const summary = cleanTitle(event.summary);
  const when = formatWhen(event.start?.dateTime ?? "");

  if (action === "cx") {
    await deleteEvent(id);
    const sent = await notifyCustomer(
      event.extendedProperties?.private?.lineUserId,
      inEventLang(event, () => {
        const customerWhen = formatWhen(event.start?.dateTime ?? "");
        return tr(
          `ยกเลิกนัด${customerWhen} เรียบร้อยแล้วค่ะ หากต้องการนัดใหม่ พิมพ์ "จองคิว" ได้เลยนะคะ`,
          `Your appointment on ${customerWhen} has been cancelled. To book again, type "book appointment".`,
        );
      }),
    );
    const failNote = sent ? "" : "\nแจ้งลูกค้าทาง LINE ไม่สำเร็จ กรุณาติดต่อลูกค้าเอง";
    return { type: "text", text: `🚫 ยกเลิกนัดแล้ว: ${summary}\n${when}${failNote}` };
  }

  await patchEvent(id, {
    summary: (event.summary ?? "").replace(CANCEL_PREFIX, ""),
    extendedProperties: { private: { cancelRequested: null } },
  });
  return { type: "text", text: `↩️ ไม่ยกเลิก: ${summary}\n${when}\nนัดยังอยู่ กรุณาคุยกับลูกค้าใน LINE OA Manager` };
}

function patientOf(event: CalendarEvent): PrivateProps {
  const { patientName, patientPhone } = event.extendedProperties?.private ?? {};
  return patientName && patientPhone ? { patientName, patientPhone } : {};
}

// ข้อความเมื่อแอดมินยืนยันนัด ตามคู่มือการจอง v2.1 นัดเก่าที่ไม่ได้เก็บชื่อไว้ไม่มีบรรทัดชื่อ
// hint: นัดที่ยังไม่ถึงพรุ่งนี้บอกว่าจะมีข้อความเตือนก่อนวันนัด (นัดวันนี้/พรุ่งนี้ส่งการ์ดเตือนไปพร้อมกันเลย)
function confirmedText(event: CalendarEvent, hint: boolean): string {
  const start = event.start?.dateTime ?? "";
  const name = event.extendedProperties?.private?.patientName;
  const text = tr(
    `ยืนยันนัดหมายเรียบร้อยแล้วค่ะ\n${name ? `คุณ${name}\n` : ""}${formatDateLong(start)} ${timeLine(start)}\nแล้วพบกันที่ The H Smile ค่ะ 😊`,
    `Your appointment is confirmed.\n${name ? `${name}\n` : ""}${formatDateLong(start)} at ${timeLine(start)}\nSee you at The H Smile 😊`,
  );
  return hint
    ? text + tr(
      `\n\nก่อนวันนัดจะมีข้อความให้กดยืนยันอีกครั้งนะคะ หากต้องการเปลี่ยนแปลง พิมพ์ "เปลี่ยนนัด" ได้เลยค่ะ`,
      `\n\nWe'll send you a reminder the day before. To change it, type "reschedule".`,
    )
    : text;
}

// การ์ดนัดหมายที่ส่งให้ลูกค้าเมื่อแอดมินยืนยัน altText คือข้อความเดิม (แจ้งเตือนบนมือถือและแชตที่เปิดการ์ดไม่ได้)
async function confirmedMessage(event: CalendarEvent, hint: boolean): Promise<Message> {
  const start = event.start?.dateTime ?? "";
  const props = event.extendedProperties?.private ?? {};
  const row = (await getServices().catch(() => [])).find(({ name }) => name === props.service);
  const service = row ? serviceLabel(row) : props.service;
  return appointmentConfirmedCard(
    { name: props.patientName ?? undefined, date: formatDateLong(start), time: timeLine(start), service: service ?? undefined, hint },
    confirmedText(event, hint),
  );
}

async function requestReschedule(
  service: Service,
  right: string,
  visit: string,
  date: string,
  period: string,
  start: number,
  userId: string,
  now: number,
  replaces: string,
): Promise<Message> {
  const original = await getEvent(replaces);
  const originalStart = original?.start?.dateTime ?? "";
  if (
    !original ||
    original.status === "cancelled" ||
    original.extendedProperties?.private?.lineUserId !== userId ||
    Date.parse(originalStart) <= now
  ) {
    return { type: "text", text: tr(`ไม่พบนัดเดิมค่ะ กรุณาโทร ${CLINIC_PHONE} นะคะ 🙏`, `We couldn't find your current appointment. Please call ${CLINIC_PHONE} 🙏`) };
  }
  const pending = (await upcomingBookings(userId, now)).find((event) => event.extendedProperties?.private?.replaces === replaces);
  if (pending) return pendingRescheduleMessage(pending);

  const slots = await slotsForDate(service, date, now);
  if (!slots.includes(start)) {
    return withPrefix(slotTakenNote(), await askTime(service, right, visit, date, period, now, replaces));
  }

  const startIso = toIso(date, start);
  const startMs = Date.parse(startIso);
  // ชื่อ เบอร์ และ HN มาจากนัดเดิมของลูกค้าคนนี้เอง
  const summary = (original.summary ?? "").replace(PENDING_PREFIX, "");
  const event = await insertEvent({
    summary: `${PENDING_PREFIX}${summary}`,
    status: "tentative",
    colorId: CALENDAR_COLOR_PENDING,
    start: { dateTime: startIso },
    end: { dateTime: new Date(startMs + service.minutes * MINUTE_MS).toISOString() },
    extendedProperties: {
      private: {
        source: "line", lineUserId: userId, service: service.name, right, visit, replaces,
        // คนไข้ของนัดเดิม ใช้ในข้อความยืนยันนัดและจำไว้สำหรับจองครั้งหน้า
        ...patientOf(original),
        ...(isEn() ? { lang: "en" } : {}),
      },
    },
  });

  if (await lostRace(event, startMs, service.minutes, now)) {
    await deleteEvent(event.id);
    return withPrefix(slotTakenNote(), await askTime(service, right, visit, date, period, now, replaces));
  }

  const change = `จาก: ${formatWhenTh(originalStart)}\nเป็น: ${formatWhenTh(startIso)}`;
  await sendToAdmin(requestNotice(`🔁 ขอเลื่อนนัด${isEn() ? " 🇬🇧" : ""}`, summary, change, bookingActions(event.id)), "booking_notify_failed");

  console.log(JSON.stringify({ tag: "reschedule_requested" }));
  const when = formatWhen(startIso);
  return {
    type: "text",
    text: tr(
      `ส่งคำขอเลื่อนนัดเป็น${when} แล้วค่ะ นัดเดิม${formatWhen(originalStart)} ยังอยู่จนกว่าแอดมินจะยืนยันนะคะ 🙏`,
      `Your request to move to ${when} has been sent. Your current appointment on ${formatWhen(originalStart)} stays until staff confirm 🙏`,
    ),
  };
}

export async function handleBookingPostback(data: string, userId: string | undefined): Promise<Message | null> {
  const params = new URLSearchParams(data);
  const action = params.get("a");
  if (action === "attend") return handleAttendance(params.get("e") ?? "", userId);
  if (action === "cancel" || action === "keep") {
    if (!userId) return null;
    try {
      return await requestCancel(params.get("e") ?? "", userId, action === "keep");
    } catch (err) {
      return failSilently(err, userId, "(กดปุ่มยกเลิกนัด)");
    }
  }
  // เลือกนัดที่จะเลื่อน (rs) หรือยกเลิก (cq) เมื่อบัญชีมีหลายนัด
  if (action === "rs" || action === "cq") {
    if (!userId) return null;
    const id = params.get("e") ?? "";
    return action === "rs" ? startReschedule(userId, id) : startCancel(userId, id);
  }
  if (HOLD_ACTIONS.has(action ?? "")) {
    if (!userId) return null;
    try {
      return await answerHold(action ?? "", params, userId);
    } catch (err) {
      return failSilently(err, userId, "(กดปุ่มในขั้นตอนจองคิว)");
    }
  }
  // right/visit: ปุ่มจากการ์ดแบบเดิมที่ยังค้างในแชต พาเข้าลำดับใหม่
  if (!["grp", "cat", "svcs", "svc", "right", "visit", "dates", "date", "period", "times", "slot"].includes(action ?? "")) return null;
  if (!userId) return null;
  return withEarly(earlyFrom(params), () => flowPostback(action ?? "", params, userId));
}

// ปุ่มขั้นเลือกบริการ วัน ช่วง และเวลา
async function flowPostback(action: string, params: URLSearchParams, userId: string): Promise<Message | null> {
  try {
    const now = Date.now();
    const prefill = prefillFrom(params);
    if (action === "grp") return await askGroup(params.get("g") ?? "", prefill, now);
    const services = await getServices();
    if (action === "svcs") {
      return prefill.date ? await askServiceForDate(services, prefill, prefill.date, now) : await askService(prefill);
    }
    // กดชื่อหมวดที่พับอยู่: ส่งการ์ดเดิมที่เปิดหมวดนั้น
    if (action === "cat") {
      const open = params.get("c") ?? "";
      return prefill.date ? await askServiceForDate(services, prefill, prefill.date, now, open) : await askService(prefill, undefined, "", open);
    }
    let service = services.find(({ name }) => name === params.get("s"));
    // เลื่อนนัดของบริการที่ปิดหรือเปลี่ยนชื่อใน Sheet แล้ว: ใช้ข้อมูลจากนัดเดิมของลูกค้าคนนี้เอง
    if (!service && params.get("x")) {
      const original = await getEvent(params.get("x") ?? "");
      const props = original?.extendedProperties?.private;
      if (original && props?.lineUserId === userId && props.service === params.get("s")) {
        service = serviceFromEvent(original) ?? undefined;
      }
    }
    if (!service) return await askService(prefill);
    const right = RIGHTS[params.get("r") ?? ""] ? params.get("r") ?? "" : "";
    if (action === "svc" || action === "right" || action === "visit") {
      return await continueAfterService(service, { ...prefill, right: right || prefill.right }, userId, now);
    }

    // เลื่อนนัดพกสิทธิและประเภทคนไข้ของนัดเดิม (x) จองใหม่ยังไม่มีสองค่านี้
    const replaces = params.get("x") ?? "";
    const visit = replaces && VISITS[params.get("v") ?? ""] ? params.get("v") ?? "" : "";
    if (action === "dates") return await askDate(service, right, visit, now, params.get("f") ?? "", replaces);

    const date = params.get("d") ?? "";
    if (action === "date") return await askPeriod(service, right, visit, date, now, replaces);

    const period = params.get("p") ?? "";
    if (action === "period") return await askTime(service, right, visit, date, period, now, replaces);
    if (action === "times") return await askTime(service, right, visit, date, period, now, replaces, true);
    const start = Number(params.get("t"));
    if (replaces) return await requestReschedule(service, right, visit, date, period, start, userId, now, replaces);
    return await holdSlot(service, right, date, period, start, userId, now);
  } catch (err) {
    return failSilently(err, userId, "(กดปุ่มในขั้นตอนจองคิว)");
  }
}

// นัดที่จองผ่าน LINE ในช่วงเปิดจอง นัดที่แอดมินลงเองไม่มี LINE ID จึงหาไม่เจอ
// ส่งเป็นการ์ด (เจ้าของสั่ง 2026-12) altText คือข้อความเดิม แสดงในแจ้งเตือนและแชตที่เปิดการ์ดไม่ได้
const MAX_APPOINTMENTS_ON_CARD = 6;
export async function describeNextAppointment(userId: string, now: number): Promise<Message | null> {
  const limit = Date.parse(endOfDay(dateAt(now, BOOKING_DAYS_AHEAD)));
  const bookings = (await findUserEvents("lineUserId", userId, now))
    .filter((event) => {
      const start = Date.parse(event.start?.dateTime ?? "");
      return !event.extendedProperties?.private?.awaitingDetailsFor && start > now && start <= limit;
    })
    .sort((a, b) => Date.parse(a.start?.dateTime ?? "") - Date.parse(b.start?.dateTime ?? ""));
  if (bookings.length === 0) return null;
  // บัญชีเดียวมีนัดของหลายคนได้ จึงบอกทุกนัดพร้อมชื่อคนไข้และสถานะที่ยังรออยู่ (เจ้าของสั่ง 2026-12)
  const status = (event: CalendarEvent) => {
    const props = event.extendedProperties?.private ?? {};
    if (props.cancelRequested) return tr(" (ขอยกเลิกแล้ว รอเจ้าหน้าที่ยืนยัน)", " (cancellation waiting for staff)");
    if (props.replaces) return tr(" (ขอเลื่อนมาเวลานี้ รอเจ้าหน้าที่ยืนยัน)", " (requested new time, waiting for staff)");
    if (event.status === "tentative") return tr(" (รอเจ้าหน้าที่ยืนยัน)", " (waiting for staff to confirm)");
    return "";
  };
  const who = (event: CalendarEvent) => event.extendedProperties?.private?.patientName ?? "";
  const services = await getServices().catch(() => []);
  const items: AppointmentItem[] = bookings.slice(0, MAX_APPOINTMENTS_ON_CARD).map((event) => {
    const start = event.start?.dateTime ?? "";
    const props = event.extendedProperties?.private ?? {};
    const row = services.find(({ name }) => name === props.service);
    const pending = status(event).trim().replace(/^\(|\)$/g, "");
    return {
      name: who(event) || undefined,
      date: formatDateLong(start),
      time: timeLine(start),
      service: (row ? serviceLabel(row) : props.service) ?? undefined,
      status: pending ? `⏳ ${pending}` : tr("✅ ยืนยันแล้ว", "✅ Confirmed"),
      tone: props.cancelRequested ? "stop" : pending ? "wait" : "ok",
    };
  });
  return appointmentsCard(items, appointmentsText(bookings, status, who));
}

function appointmentsText(
  bookings: CalendarEvent[],
  status: (event: CalendarEvent) => string,
  who: (event: CalendarEvent) => string,
): string {
  if (bookings.length === 1) {
    const [next] = bookings;
    const when = formatWhen(next.start?.dateTime ?? "");
    const name = who(next);
    return tr(
      `นัดของ${name ? `คุณ${name} ` : "คุณ"}คือ${when}${status(next)} ค่ะ 😊`,
      `${name ? `${name}'s appointment` : "Your appointment"} is on ${when}${status(next)} 😊`,
    );
  }
  const lines = bookings.map((event) => {
    const name = who(event);
    const when = formatWhen(event.start?.dateTime ?? "");
    return `• ${name ? tr(`คุณ${name}: `, `${name}: `) : ""}${when}${status(event)}`;
  });
  return tr(`คุณลูกค้ามี ${bookings.length} นัดค่ะ 😊\n`, `You have ${bookings.length} appointments 😊\n`) + lines.join("\n");
}

// "4, 11 และ 18" / "4, 11 and 18"
function dayList(days: string[]): string {
  const numbers = days.map((day) => String(Number(day.slice(8))));
  return numbers.length > 1 ? `${numbers.slice(0, -1).join(", ")} ${tr("และ", "and")} ${numbers.at(-1)}` : numbers[0];
}

// วันที่คุณหมอเข้าตั้งแต่วันนี้ถึงสิ้นเดือน คืน null เมื่อเดือนนั้นผ่านไปแล้ว
export async function describeDoctorDays(year: number, month: number, now: number): Promise<string | null> {
  const first = `${year}-${pad(month)}-01`;
  const last = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const from = first < dateAt(now, 0) ? dateAt(now, 0) : first;
  if (from > last) return null;
  const monthName = `เดือน${MONTH_SHORT[month - 1]}`;
  const monthEn = new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1)));

  const [doctorDays, hours] = await Promise.all([listDoctorDays(toIso(from, 0), endOfDay(last)), getBookingHours()]);
  const inMonth = doctorDays.filter((day) => day >= from && day <= last);
  if (inMonth.length > 0) {
    return tr(`${monthName} คุณหมอเข้าวันที่ ${dayList(inMonth)} ค่ะ 😊`, `In ${monthEn}, the dentist is in on the ${dayList(inMonth)} 😊`);
  }

  // ไม่ได้ลง event หมอเข้า: คุณหมอเข้าทุกวันที่คลินิกเปิด บอกวันปิดจากแท็บเวลาจองแทน
  const closed: string[] = [];
  for (let day = from; day <= last; day = new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)) {
    if (rangesFor(day, hours).length === 0) closed.push(day);
  }
  return closed.length > 0
    ? tr(
      `${monthName} คุณหมอเข้าทุกวันที่คลินิกเปิด โดยคลินิกปิดวันที่ ${dayList(closed)} ค่ะ 😊`,
      `In ${monthEn}, the dentist is in every day the clinic is open. The clinic is closed on the ${dayList(closed)} 😊`,
    )
    : tr(`${monthName} คุณหมอเข้าทุกวันค่ะ 😊`, `In ${monthEn}, the dentist is in every day 😊`);
}

// "วันที่28หยุดไหม" "วันนี้คลินิกเปิดไหม" "พรุ่งนี้เปิดกี่โมง": ตอบจากแท็บเวลาจอง (รวมวันหยุดพิเศษ) ของวันนั้นเลย
// ไม่ใช่คำถามแบบนี้ ไม่มีวันที่ หรือถามเรื่องคิว/นัด คืน null ให้ไปทางเดิม
const OPEN_WORD = /เปิด|ปิด|หยุด|ทำการ|\bopen\b|\bclosed?\b/i;
const QUESTION_WORD = /ไหม|มั้ย|มั๊ย|ไม๊|หรือเปล่า|รึเปล่า|หรือป่าว|ป่าว|เปล่า|หรือไม่|กี่โมง|\?|\b(?:is|are|do|does|will)\b/i;
const ASKS_TIME = /กี่โมง|\bwhat time\b|\bhours\b/i;
const ABOUT_BOOKING = /คิว|นัด|จอง|\bbook|\bappointment|\bslot/i;
const OPEN_DAY_LIMIT = 120;
const minutesOfDay = (now: number) => Math.floor(((now + OFFSET_MS) % DAY_MS) / MINUTE_MS);

export type OpenDayAnswer = { text: string; closed: boolean; month: string };

export async function describeOpenDay(text: string, now: number): Promise<OpenDayAnswer | null> {
  if (!OPEN_WORD.test(text) || !QUESTION_WORD.test(text) || ABOUT_BOOKING.test(text)) return null;
  const parsed = parseDateText(text, now);
  if (!parsed || parsed.weekdayMismatch) return null;
  const { date } = parsed;
  if (date < dateAt(now, 0) || date > dateAt(now, OPEN_DAY_LIMIT)) return null;

  const ranges = rangesFor(date, await getBookingHours());
  const day = formatDate(date);
  const month = date.slice(0, 7);
  if (ranges.length === 0) return { text: tr(`${day} คลินิกปิดค่ะ`, `The clinic is closed on ${day}.`), closed: true, month };
  // ถามเวลาเปิดของวันที่เปิด ให้ FAQ ตอบเวลา แท็บเวลาจองไม่ใช่เวลาเปิดปิดของคลินิก
  if (ASKS_TIME.test(text)) return null;
  // วันนี้เลยเวลาจองสุดท้ายแล้ว ไม่รู้ว่าคลินิกยังเปิดอยู่ไหม ให้ไปทางเดิม
  if (date === dateAt(now, 0) && minutesOfDay(now) >= Math.max(...ranges.map(({ close }) => close))) return null;
  return { text: tr(`${day} คลินิกเปิดค่ะ 😊`, `The clinic is open on ${day} 😊`), closed: false, month };
}

async function notifyCustomer(userId: string | null | undefined, message: string | Message): Promise<boolean> {
  if (!userId) return false;
  try {
    await getLineClient().pushMessage({ to: userId, messages: [typeof message === "string" ? { type: "text", text: message } : message] });
    return true;
  } catch (err) {
    console.error(JSON.stringify({
      tag: "booking_customer_notify_failed",
      status: (err as { status?: number }).status,
    }));
    return false;
  }
}

function appointmentDate(start: string): string {
  return dateAt(Date.parse(start), 0);
}

// ส่งข้อความนำ (เช่น ยืนยันนัดแล้ว) ไปพร้อมการ์ดเตือนนัดใน push เดียว นับโควต้าครั้งเดียว
async function sendReminder(event: CalendarEvent, lead?: Message): Promise<boolean> {
  const userId = event.extendedProperties?.private?.lineUserId;
  const start = event.start?.dateTime;
  if (!userId || !start) return false;

  try {
    await getLineClient().pushMessage({
      to: userId,
      messages: [
        ...(lead ? [lead] : []),
        inEventLang(event, () => reminderCard(formatWhen(start), event.id)),
      ],
    });
  } catch (err) {
    console.error(JSON.stringify({
      tag: "reminder_failed",
      status: (err as { status?: number }).status,
    }));
    return false;
  }
  await patchEvent(event.id, {
    extendedProperties: { private: { reminderFor: appointmentDate(start) } },
  });
  return true;
}

// ส่งได้เฉพาะนัดที่ลูกค้าจองผ่าน LINE เพราะนัดที่ทีมลงเองไม่มี LINE ID ของคนไข้
export async function sendDailyReminders(now: number): Promise<{ sent: number; failed: number }> {
  const tomorrow = dateAt(now, 1);
  const events = await listEvents({
    privateExtendedProperty: "source=line",
    timeMin: toIso(tomorrow, 0),
    timeMax: endOfDay(tomorrow),
  });

  let sent = 0;
  let failed = 0;
  for (const event of events) {
    const start = event.start?.dateTime;
    if (
      !start ||
      appointmentDate(start) !== tomorrow ||
      event.status !== "confirmed" ||
      event.colorId === CALENDAR_COLOR_CONFIRMED ||
      event.extendedProperties?.private?.reminderFor === tomorrow ||
      event.extendedProperties?.private?.cancelRequested
    ) continue;

    if (await sendReminder(event)) sent++;
    else failed++;
  }
  console.log(JSON.stringify({ tag: "reminders", sent, failed }));
  return { sent, failed };
}

async function handleAttendance(id: string, userId: string | undefined): Promise<Message> {
  try {
    const event = await getEvent(id);
    if (!event || event.status === "cancelled" || event.extendedProperties?.private?.lineUserId !== userId) {
      return { type: "text", text: tr(`ไม่พบนัดนี้ค่ะ กรุณาโทร ${CLINIC_PHONE} นะคะ 🙏`, `We couldn't find this appointment. Please call ${CLINIC_PHONE} 🙏`) };
    }
    const start = event.start?.dateTime ?? "";
    if (Date.parse(start) <= Date.now()) {
      return { type: "text", text: tr("นัดนี้ผ่านไปแล้วค่ะ", "This appointment has already passed.") };
    }
    if (event.colorId !== CALENDAR_COLOR_CONFIRMED) {
      await patchEvent(id, { colorId: CALENDAR_COLOR_CONFIRMED });
      console.log(JSON.stringify({ tag: "attendance_confirmed" }));
    }
    return { type: "text", text: tr(`ขอบคุณที่ยืนยันค่ะ พบกัน${formatWhen(start)} นะคะ 😊`, `Thank you for confirming. See you on ${formatWhen(start)} 😊`) };
  } catch (err) {
    logBookingError(err);
    return { type: "text", text: tr(`ยืนยันไม่สำเร็จค่ะ กรุณาลองใหม่ หรือโทร ${CLINIC_PHONE} นะคะ 🙏`, `Sorry, we couldn't confirm. Please try again or call ${CLINIC_PHONE} 🙏`) };
  }
}

// ยืนยัน: นัดใหม่เป็นสีฟ้าแล้วลบนัดเดิม ปฏิเสธ: ลบนัดใหม่ นัดเดิมยังอยู่
async function decideReschedule(
  action: string | null,
  event: CalendarEvent,
  replaces: string,
  summary: string,
  when: string,
  failNote: string,
): Promise<Message> {
  const userId = event.extendedProperties?.private?.lineUserId;
  const start = event.start?.dateTime ?? "";
  const original = await getEvent(replaces);
  const originalLive = original && original.status !== "cancelled";

  if (action === "ok") {
    await patchEvent(event.id, {
      status: "confirmed",
      colorId: CALENDAR_COLOR_UNCONFIRMED,
      summary,
      extendedProperties: { private: { replaces: null } },
    });
    if (originalLive) await deleteEvent(replaces);
    const sent = appointmentDate(start) <= dateAt(Date.now(), 1)
      ? await sendReminder(event)
      : await notifyCustomer(
          userId,
          inEventLang(event, () => tr(
            `แอดมินยืนยันการเลื่อนนัดแล้วค่ะ นัดใหม่คือ${when} ก่อนวันนัดจะมีข้อความให้กดยืนยันอีกครั้งนะคะ 😊`,
            `Your appointment has been moved to ${formatWhen(start)}. We'll send you a reminder the day before 😊`,
          )),
        );
    return { type: "text", text: `✅ ยืนยันเลื่อนนัดแล้ว: ${summary}\nนัดใหม่ ${when} (ลบนัดเดิมแล้ว)${sent ? "" : failNote}` };
  }

  await deleteEvent(event.id);
  const sent = await notifyCustomer(
    userId,
    inEventLang(event, () => {
      const keep = originalLive ? tr(` นัดเดิม${formatWhen(original.start?.dateTime ?? "")} ยังอยู่นะคะ`, ` Your appointment on ${formatWhen(original.start?.dateTime ?? "")} stays as it is.`) : "";
      return tr(
        `ขออภัยค่ะ เวลา${when} ไม่สะดวก${keep} หากต้องการเลื่อนเป็นเวลาอื่น พิมพ์ "เลื่อนนัด" หรือโทร ${CLINIC_PHONE} ได้เลยนะคะ 🙏`,
        `Sorry, ${formatWhen(start)} is not available.${keep} To choose another time, type "reschedule" or call ${CLINIC_PHONE} 🙏`,
      );
    }),
  );
  return { type: "text", text: `❌ ปฏิเสธการเลื่อนนัด: ${summary}\n${when} (นัดเดิมยังอยู่)${sent ? "" : failNote}` };
}

export async function handleAdminPostback(data: string): Promise<Message> {
  const params = new URLSearchParams(data);
  const action = params.get("a");
  const id = params.get("e") ?? "";

  try {
    const event = await getEvent(id);
    if (action === "cx" || action === "ck") return await decideCancel(action, event, id);
    if (!event || event.status === "cancelled") {
      return { type: "text", text: "นัดนี้ถูกลบหรือยกเลิกไปแล้วค่ะ" };
    }
    if (event.status === "confirmed") {
      return { type: "text", text: "นัดนี้ยืนยันไปแล้วค่ะ" };
    }

    const userId = event.extendedProperties?.private?.lineUserId;
    const summary = (event.summary ?? "").replace(PENDING_PREFIX, "");
    const start = event.start?.dateTime ?? "";
    const when = formatWhen(start);
    const failNote = "\nแจ้งลูกค้าทาง LINE ไม่สำเร็จ กรุณาติดต่อลูกค้าเอง";

    const replaces = event.extendedProperties?.private?.replaces;
    if (replaces) return await decideReschedule(action, { ...event, id }, replaces, summary, when, failNote);

    if (action === "ok") {
      await patchEvent(id, { status: "confirmed", colorId: CALENDAR_COLOR_UNCONFIRMED, summary });
      // นัดวันนี้หรือพรุ่งนี้อาจพ้นรอบแจ้งเตือนแล้ว จึงส่งปุ่มยืนยันไปพร้อมข้อความยืนยันนัดทันที
      const soon = appointmentDate(start) <= dateAt(Date.now(), 1);
      const card = await inEventLang(event, () => confirmedMessage(event, !soon));
      const sent = soon ? await sendReminder({ ...event, id }, card) : await notifyCustomer(userId, card);
      return { type: "text", text: `✅ ยืนยันแล้ว: ${summary}\n${when}${sent ? "" : failNote}` };
    }

    await deleteEvent(id);
    const sent = await notifyCustomer(
      userId,
      inEventLang(event, () => tr(
        `ขออภัยค่ะ คิว${when} ไม่สะดวก พิมพ์ "จองคิว" เพื่อเลือกเวลาใหม่ หรือโทร ${CLINIC_PHONE} ได้เลยนะคะ 🙏`,
        `Sorry, ${formatWhen(start)} is not available. Type "book appointment" to choose a new time, or call ${CLINIC_PHONE} 🙏`,
      )),
    );
    return { type: "text", text: `❌ ปฏิเสธแล้ว: ${summary}\n${when}${sent ? "" : failNote}` };
  } catch (err) {
    logBookingError(err);
    return { type: "text", text: "ทำรายการไม่สำเร็จ กรุณาลองใหม่ หรือแก้ไขใน Google Calendar ค่ะ" };
  }
}
