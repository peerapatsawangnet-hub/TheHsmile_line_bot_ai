import Papa from "papaparse";
import { SHEET_CACHE_MS, SHEET_TIMEOUT_MS } from "./config";

// needsDoctor: นัดได้เฉพาะวันที่คุณหมอเข้า ค่าว่างถือว่าต้องใช้คุณหมอ
// acceptsRights: ใช้สิทธิ สปสช และประกันสังคมได้ ค่าว่างถือว่าใช้ได้ FALSE คือชำระเองเท่านั้น
// rights: สิทธิที่ใช้กับบริการนี้ได้ (gold/sso/self) คอลัมน์ accepts_rights ใส่ชื่อสิทธิได้ เช่น "ประกันสังคม"
// คือใช้ประกันสังคมหรือชำระเอง ใช้บัตรทองไม่ได้ (ผ่าฟันคุด เจ้าของสั่ง 2026-12) ชำระเองได้เสมอ
// group: บริการที่ใส่กลุ่มเดียวกันรวมเป็นปุ่มเดียวบนการ์ดแรก กดแล้วจึงเลือกบริการในกลุ่ม ว่างคือปุ่มของตัวเอง
// bookingNote: ข้อความที่ต่อท้ายข้อความ "ส่งคำขอนัด…" เฉพาะบริการนี้ ว่างคือไม่ต่อ
// minDaysAhead: ต้องจองล่วงหน้าอย่างน้อยกี่วัน เช่น ฟอกสีฟัน ZOOM 7 ว่างคือ 0 (ใช้แค่เกณฑ์ 1 ชั่วโมงเดิม)
export const ALL_RIGHTS = ["gold", "sso", "self"];

export function rightsOf(value: string | undefined): { acceptsRights: boolean; rights: string[] } {
  const text = value?.trim() ?? "";
  if (text.toUpperCase() === "FALSE") return { acceptsRights: false, rights: ["self"] };
  const listed = [
    ...(/บัตรทอง|สปสช|30\s*บาท|gold|ucs/i.test(text) ? ["gold"] : []),
    ...(/ประกันสังคม|social|sso/i.test(text) ? ["sso"] : []),
  ];
  // ว่าง TRUE หรืออ่านชื่อสิทธิไม่ออก ถือว่าใช้ได้ทุกสิทธิเหมือนเดิม
  if (listed.length === 0) return { acceptsRights: true, rights: ALL_RIGHTS };
  return { acceptsRights: true, rights: [...listed, "self"] };
}

export type Service = {
  name: string;
  minutes: number;
  needsDoctor: boolean;
  acceptsRights: boolean;
  rights: string[];
  group: string;
  // category: หมวดบนการ์ดเลือกบริการ (คุณหมอเลือกแบบพับ-เปิด) ว่างทุกแถวคือการ์ดแบบเดิม
  category: string;
  categoryEn: string;
  bookingNote: string;
  minDaysAhead: number;
  // ชื่อและข้อความภาษาอังกฤษ (service_en, group_en, booking_note_en) ว่างคือใช้ภาษาไทย / ไม่ต่อข้อความ
  nameEn: string;
  groupEn: string;
  bookingNoteEn: string;
};
export type TimeRange = { open: number; close: number };
export type BookingHours = {
  // คีย์คือเลขวันแบบ Date.getDay() วันที่ไม่มีแถวถือว่าปิด
  weekly: Record<number, TimeRange[]>;
  // คีย์คือ YYYY-MM-DD ใช้แทนเวลาปกติของวันนั้น ถ้าไม่ใส่เวลาถือว่าปิด
  dates: Record<string, TimeRange[]>;
};

type Row = Record<string, string | undefined>;

const THAI_DAYS = ["อาทิตย์", "จันทร์", "อังคาร", "พุธ", "พฤหัสบดี", "ศุกร์", "เสาร์"];

const caches = new Map<string, { rows: Row[]; fetchedAt: number }>();

export async function getRows(envName: string): Promise<Row[]> {
  const url = process.env[envName];
  if (!url) throw new Error(`${envName} is not set`);

  const cached = caches.get(envName);
  if (cached && Date.now() - cached.fetchedAt < SHEET_CACHE_MS) return cached.rows;

  try {
    const res = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(SHEET_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Sheet responded with status ${res.status}`);

    const { data } = Papa.parse<Row>(await res.text(), {
      header: true,
      skipEmptyLines: true,
      transformHeader: (header) => header.trim(),
    });
    caches.set(envName, { rows: data, fetchedAt: Date.now() });
    return data;
  } catch (err) {
    if (cached) {
      console.warn(JSON.stringify({ tag: "booking_sheet_stale", envName }));
      return cached.rows;
    }
    throw err;
  }
}

function parseTime(value: string | undefined): number | null {
  const match = value?.trim().match(/^(\d{1,2})[:.](\d{2})$/);
  if (!match) return null;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return minutes <= 24 * 60 ? minutes : null;
}

export async function getServices(): Promise<Service[]> {
  const rows = await getRows("SERVICES_CSV_URL");
  return rows.flatMap((row) => {
    const name = row.service?.trim();
    const minutes = Number(row.duration_minutes);
    if (!name || !(minutes > 0) || row.active?.trim().toUpperCase() === "FALSE") return [];
    return [{
      name,
      minutes,
      needsDoctor: row.needs_doctor?.trim().toUpperCase() !== "FALSE",
      ...rightsOf(row.accepts_rights),
      group: row.group?.trim() ?? "",
      category: row.category?.trim() ?? "",
      categoryEn: row.category_en?.trim() ?? "",
      bookingNote: row.booking_note?.trim() ?? "",
      minDaysAhead: Math.max(0, Math.floor(Number(row.min_days_ahead?.trim() || 0)) || 0),
      nameEn: row.service_en?.trim() ?? "",
      groupEn: row.group_en?.trim() ?? "",
      bookingNoteEn: row.booking_note_en?.trim() ?? "",
    }];
  });
}

// แท็บ doctor_schedule ไม่บังคับ: month (YYYY-MM), image_url
export async function getDoctorScheduleImage(month: string): Promise<string | null> {
  if (!process.env.DOCTOR_SCHEDULE_CSV_URL) return null;
  const rows = await getRows("DOCTOR_SCHEDULE_CSV_URL");
  const url = rows.find((row) => row.month?.trim() === month)?.image_url?.trim();
  return url?.startsWith("https://") ? url : null;
}

export async function getBookingHours(): Promise<BookingHours> {
  const rows = await getRows("HOURS_CSV_URL");
  const hours: BookingHours = { weekly: {}, dates: {} };

  for (const row of rows) {
    const day = row.day?.trim() ?? "";
    const open = parseTime(row.open);
    const close = parseTime(row.close);
    const range = open !== null && close !== null && open < close ? [{ open, close }] : [];

    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      hours.dates[day] = [...(hours.dates[day] ?? []), ...range];
      continue;
    }
    const weekday = THAI_DAYS.indexOf(day.replace(/^วัน/, ""));
    if (weekday >= 0) hours.weekly[weekday] = [...(hours.weekly[weekday] ?? []), ...range];
  }
  return hours;
}
