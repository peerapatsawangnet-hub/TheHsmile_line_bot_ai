import { messagingApi } from "@line/bot-sdk";
import { getRows } from "./booking-config";
import { isEn, tr } from "./i18n";

// เมนูบริการแบบรายการ (คุณหมอเลือกแบบที่ 1): ไอคอน หมวด รายการย่อย และลูกศร กดแล้วส่งคำถามของหมวดนั้น
// ซึ่งตอบด้วยแถว FAQ เดิม (รายละเอียด ราคา ปุ่มจองคิว) เนื้อหาทุกบรรทัดมาจากแท็บ service_menu
// คอลัมน์: icon,title,subtitle,question,active,title_en,subtitle_en
// ไม่ตั้ง SERVICE_MENU_CSV_URL หรือแท็บว่าง ใช้คำตอบ FAQ เดิม
export type MenuItem = { icon: string; title: string; subtitle: string; question: string; titleEn: string; subtitleEn: string };

const NAVY = "#15334E";
const TEAL = "#269E94";
const MINT = "#E4F3F1";
const GREY = "#647483";
const MAX_ITEMS = 12;

// ข้อความที่ขอดูบริการทั้งหมด (ปุ่ม Rich Menu "มีบริการอะไรบ้าง" และที่ลูกค้าพิมพ์เอง) ทั้งข้อความต้องเป็นเรื่องนี้
const MENU_REQUEST =
  /^(?:มี|ขอ|ดู|อยาก)*\s*(?:เมนู)?บริการ(?:ทั้งหมด|ของคลินิก|อะไรบ้าง|มีอะไรบ้าง|อะไร)?\s*(?:คะ|ค่ะ|ครับ|คับ|จ้า|นะ|หน่อย|บ้าง)*\s*[?？]*$|^what services do you (?:offer|have)(?: and how much)?\??$|^(?:our |your )?services\??$/i;

export function isServiceMenuRequest(text: string): boolean {
  return MENU_REQUEST.test(text.trim());
}

export async function getServiceMenu(): Promise<MenuItem[]> {
  if (!process.env.SERVICE_MENU_CSV_URL) return [];
  const rows = await getRows("SERVICE_MENU_CSV_URL");
  return rows
    .filter((row) => (row.active ?? "").trim().toUpperCase() !== "FALSE")
    .map((row) => ({
      icon: row.icon?.trim() ?? "",
      title: row.title?.trim() ?? "",
      subtitle: row.subtitle?.trim() ?? "",
      question: row.question?.trim() ?? "",
      titleEn: row.title_en?.trim() ?? "",
      subtitleEn: row.subtitle_en?.trim() ?? "",
    }))
    .filter((item) => item.title && item.question)
    .slice(0, MAX_ITEMS);
}

// ลูกค้าภาษาอังกฤษเห็นชื่อภาษาอังกฤษ บอทได้คำถามภาษาไทยไปตอบจาก FAQ เหมือนปุ่ม FAQ (a=faq)
function itemAction(item: MenuItem, title: string): messagingApi.Action {
  if (isEn()) {
    return { type: "postback", label: title.slice(0, 40), data: `a=faq&l=en&q=${encodeURIComponent(item.question)}`, displayText: title };
  }
  return { type: "message", label: title.slice(0, 40), text: item.question };
}

// ช่อง icon ใส่ emoji หรือลิงก์รูป https (ชุดไอคอนเส้นสี Teal อยู่ที่ public/service-icons)
function iconOf(icon: string): messagingApi.FlexComponent {
  if (/^https:\/\/\S+$/.test(icon)) return { type: "image", url: icon, size: "28px", aspectMode: "fit" };
  return { type: "text", text: icon || "🦷", size: "lg", align: "center", color: TEAL };
}

function itemRow(item: MenuItem): messagingApi.FlexBox {
  const title = (isEn() && item.titleEn) || item.title;
  const subtitle = isEn() ? item.subtitleEn : item.subtitle;
  return {
    type: "box",
    layout: "horizontal",
    spacing: "md",
    paddingTop: "md",
    paddingBottom: "md",
    alignItems: "center",
    action: itemAction(item, title),
    contents: [
      {
        type: "box",
        layout: "vertical",
        width: "40px",
        height: "40px",
        cornerRadius: "20px",
        backgroundColor: MINT,
        justifyContent: "center",
        alignItems: "center",
        flex: 0,
        contents: [iconOf(item.icon)],
      },
      {
        type: "box",
        layout: "vertical",
        flex: 1,
        contents: [
          { type: "text", text: title, weight: "bold", size: "sm", color: NAVY, wrap: true },
          ...(subtitle ? [{ type: "text" as const, text: subtitle, size: "xs", color: GREY, wrap: true }] : []),
        ],
      },
      { type: "text", text: "›", size: "xl", color: GREY, flex: 0 },
    ],
  };
}

export function serviceMenuCard(items: MenuItem[]): messagingApi.FlexMessage {
  const heading = tr("😊 สนใจบริการด้านไหนคะ", "😊 Which service are you interested in?");
  const lead = tr("เลือกดูรายละเอียดและราคาค่ารักษาได้เลยค่ะ", "Tap a service to see details and prices.");
  const rows: messagingApi.FlexComponent[] = items.flatMap((item, i) =>
    i === 0 ? [itemRow(item)] : [{ type: "separator" as const, color: "#E5E9EE" }, itemRow(item)]);
  const titles = items.map((item) => (isEn() && item.titleEn) || item.title).join(", ");
  return {
    type: "flex",
    altText: `${heading}\n${titles}`.slice(0, 1500),
    contents: {
      type: "bubble",
      size: "mega",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          { type: "text", text: heading, weight: "bold", size: "lg", color: NAVY, wrap: true },
          { type: "text", text: lead, size: "sm", color: GREY, wrap: true },
          { type: "separator", margin: "md", color: "#E5E9EE" },
          { type: "box", layout: "vertical", contents: rows },
        ],
      },
      footer: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          {
            type: "button",
            style: "primary",
            color: TEAL,
            height: "md",
            action: { type: "message", label: tr("📅 นัดหมาย / จองคิว", "📅 Book appointment"), text: tr("จองคิว", "Book appointment") },
          },
          {
            type: "button",
            style: "secondary",
            height: "md",
            action: { type: "message", label: tr("💬 สอบถามแอดมิน", "💬 Talk to staff"), text: tr("คุยกับแอดมิน", "Talk to staff") },
          },
        ],
      },
    },
  };
}
