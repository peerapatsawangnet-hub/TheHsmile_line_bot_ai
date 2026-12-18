import { messagingApi } from "@line/bot-sdk";
import { BUTTON_COLOR, CLINIC_PHONE, HEADING_COLOR, CLINIC_PHONE_URI, HANDOFF_REPLY, HANDOFF_REPLY_EN, URGENT_BUTTON_COLOR } from "./config";
import { isEn, tr } from "./i18n";

export const BOOKING_CARD_NOTE = "เติม HN หรือแก้เวลาใน Google Calendar ก่อนกดยืนยันได้ ลูกค้าจะได้รับเวลาล่าสุด";

export type AdminCardAction = { label: string; data: string };

export function bookingActions(eventId: string): [AdminCardAction, AdminCardAction] {
  return [{ label: "ยืนยัน", data: `a=ok&e=${eventId}` }, { label: "ปฏิเสธ", data: `a=no&e=${eventId}` }];
}

// การ์ดในกลุ่มแอดมิน: ปุ่มแรกคือทำตามคำขอ ปุ่มที่สองคือไม่ทำ
export function bookingRequestCard(
  summary: string,
  when: string,
  [yes, no]: [AdminCardAction, AdminCardAction],
  { title = "🗓️ คำขอนัดใหม่", note = BOOKING_CARD_NOTE }: { title?: string; note?: string } = {},
): messagingApi.FlexMessage {
  return {
    type: "flex",
    altText: `${title} ${when}`,
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          { type: "text", text: title, weight: "bold", size: "lg" },
          { type: "text", text: summary, wrap: true },
          { type: "text", text: when, wrap: true },
          ...(note ? [{ type: "text" as const, text: note, wrap: true, size: "xs", color: "#666666" }] : []),
        ],
      },
      footer: {
        type: "box",
        layout: "horizontal",
        spacing: "sm",
        contents: [
          { type: "button", style: "primary", action: { type: "postback", ...yes } },
          { type: "button", style: "secondary", action: { type: "postback", ...no } },
        ],
      },
    },
  };
}

// ภาษาตามนัด (ผู้เรียกครอบด้วยภาษาของลูกค้า) ปุ่มยืนยันพก l=en ให้คำตอบหลังกดเป็นภาษาเดิม
export function reminderCard(when: string, eventId: string): messagingApi.FlexMessage {
  const confirm = tr("ยืนยันมาตามนัด", "I'll be there");
  const change = tr("ขอเปลี่ยนนัด", "Reschedule");
  return {
    type: "flex",
    altText: tr(`แจ้งเตือนนัด ${when} กรุณากดยืนยันค่ะ`, `Appointment reminder: ${when}. Please confirm.`),
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          { type: "text", text: tr("🦷 แจ้งเตือนนัดหมาย", "🦷 Appointment reminder"), weight: "bold", size: "lg" },
          { type: "text", text: when, wrap: true },
          { type: "text", text: tr("กรุณากดยืนยันว่าจะมาตามนัดนะคะ", "Please confirm that you'll come."), wrap: true },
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
            color: BUTTON_COLOR,
            action: { type: "postback", label: confirm, data: `a=attend&e=${eventId}${isEn() ? "&l=en" : ""}`, displayText: confirm },
          },
          {
            type: "button",
            style: "secondary",
            action: { type: "message", label: change, text: change },
          },
        ],
      },
    },
  };
}

// การ์ดแจ้งลูกค้าเมื่อแอดมินยืนยันนัด (เจ้าของขอให้เป็นการ์ดนัดหมายที่สวยงาม 2026-12) ธีม Teal/Navy เดียวกับการ์ดจอง
// hint: นัดที่ยังไม่ถึงพรุ่งนี้ บอกว่าจะมีข้อความเตือนก่อนวันนัด และมีปุ่มเลื่อน/ยกเลิกนัด
// นัดวันนี้/พรุ่งนี้ไม่มี hint เพราะการ์ดเตือนนัดที่มีปุ่มยืนยันส่งตามไปใน push เดียวกัน
export type ConfirmedAppointment = { name?: string; date: string; time: string; service?: string; hint: boolean };

export function appointmentConfirmedCard(info: ConfirmedAppointment, altText: string): messagingApi.FlexMessage {
  const MINT = "#E4F3F1";
  const GREY = "#647483";
  const row = (icon: string, text: string): messagingApi.FlexBox => ({
    type: "box",
    layout: "horizontal",
    spacing: "md",
    contents: [
      { type: "text", text: icon, flex: 0, size: "md" },
      { type: "text", text, size: "md", color: "#1F2937", wrap: true, flex: 1 },
    ],
  });
  const command = (th: string, en: string): messagingApi.FlexButton => ({
    type: "button",
    style: "secondary",
    height: "sm",
    flex: 1,
    action: { type: "message", label: tr(th, en), text: tr(th, en) },
  });
  return {
    type: "flex",
    altText: altText.slice(0, 1500),
    contents: {
      type: "bubble",
      size: "mega",
      header: {
        type: "box",
        layout: "vertical",
        backgroundColor: BUTTON_COLOR,
        paddingAll: "lg",
        spacing: "xs",
        contents: [
          { type: "text", text: "THE H SMILE", size: "xxs", color: "#FFFFFF", weight: "bold" },
          { type: "text", text: tr("✅ ยืนยันนัดหมายเรียบร้อยแล้วค่ะ", "✅ Your appointment is confirmed"), size: "lg", color: "#FFFFFF", weight: "bold", wrap: true },
        ],
      },
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          ...(info.name
            ? [
              { type: "text" as const, text: tr("ผู้เข้ารับการรักษา", "Patient"), size: "xs", color: GREY },
              { type: "text" as const, text: tr(`คุณ${info.name}`, info.name), size: "xl", weight: "bold" as const, color: HEADING_COLOR, wrap: true, margin: "none" },
            ]
            : []),
          {
            type: "box",
            layout: "vertical",
            backgroundColor: MINT,
            cornerRadius: "md",
            paddingAll: "md",
            spacing: "sm",
            contents: [
              row("📅", info.date),
              row("🕒", info.time),
              ...(info.service ? [row("🦷", info.service)] : []),
            ],
          },
          { type: "text", text: tr("แล้วพบกันที่ The H Smile ค่ะ 😊", "See you at The H Smile 😊"), weight: "bold", color: HEADING_COLOR, wrap: true },
          ...(info.hint
            ? [{ type: "text" as const, text: tr("ก่อนวันนัดจะมีข้อความให้กดยืนยันอีกครั้งนะคะ", "We'll send you a reminder the day before."), size: "xs", color: GREY, wrap: true }]
            : []),
        ],
      },
      ...(info.hint
        ? {
          footer: {
            type: "box",
            layout: "horizontal",
            spacing: "sm",
            contents: [command("เลื่อนนัด", "Reschedule"), command("ยกเลิกนัด", "Cancel appointment")],
          } as messagingApi.FlexBox,
        }
        : {}),
    },
  };
}

// การ์ดตอบ "มีกี่นัด" / "นัดกี่โมง" (เจ้าของขอเป็นการ์ด 2026-12) ทุกนัดของบัญชีนี้ พร้อมชื่อคนไข้และสถานะ
export type AppointmentItem = { name?: string; date: string; time: string; service?: string; status: string; tone: "ok" | "wait" | "stop" };

export function appointmentsCard(items: AppointmentItem[], altText: string): messagingApi.FlexMessage {
  const MINT = "#E4F3F1";
  const TONES = { ok: BUTTON_COLOR, wait: "#B45309", stop: "#DC2626" };
  const line = (icon: string, text: string): messagingApi.FlexBox => ({
    type: "box",
    layout: "horizontal",
    spacing: "md",
    contents: [
      { type: "text", text: icon, flex: 0, size: "sm" },
      { type: "text", text, size: "sm", color: "#1F2937", wrap: true, flex: 1 },
    ],
  });
  const item = (appointment: AppointmentItem): messagingApi.FlexBox => ({
    type: "box",
    layout: "vertical",
    backgroundColor: MINT,
    cornerRadius: "md",
    paddingAll: "md",
    spacing: "sm",
    contents: [
      ...(appointment.name
        ? [{ type: "text" as const, text: tr(`คุณ${appointment.name}`, appointment.name), weight: "bold" as const, size: "md", color: HEADING_COLOR, wrap: true }]
        : []),
      line("📅", appointment.date),
      line("🕒", appointment.time),
      ...(appointment.service ? [line("🦷", appointment.service)] : []),
      { type: "text", text: appointment.status, size: "xs", weight: "bold", color: TONES[appointment.tone], wrap: true },
    ],
  });
  const command = (th: string, en: string): messagingApi.FlexButton => ({
    type: "button",
    style: "secondary",
    height: "sm",
    flex: 1,
    action: { type: "message", label: tr(th, en), text: tr(th, en) },
  });
  const title = items.length > 1
    ? tr(`📋 นัดหมายของคุณ (${items.length} นัด)`, `📋 Your appointments (${items.length})`)
    : tr("📋 นัดหมายของคุณ", "📋 Your appointment");
  return {
    type: "flex",
    altText: altText.slice(0, 1500),
    contents: {
      type: "bubble",
      size: "mega",
      header: {
        type: "box",
        layout: "vertical",
        backgroundColor: BUTTON_COLOR,
        paddingAll: "lg",
        spacing: "xs",
        contents: [
          { type: "text", text: "THE H SMILE", size: "xxs", color: "#FFFFFF", weight: "bold" },
          { type: "text", text: title, size: "lg", color: "#FFFFFF", weight: "bold", wrap: true },
        ],
      },
      body: { type: "box", layout: "vertical", spacing: "md", contents: items.map(item) },
      footer: {
        type: "box",
        layout: "horizontal",
        spacing: "sm",
        contents: [command("เลื่อนนัด", "Reschedule"), command("ยกเลิกนัด", "Cancel appointment")],
      },
    },
  };
}

// secondary: ปุ่มรอง เช่น "วันถัดไป ›" หรือ "ไม่ยกเลิก" แสดงเป็นสีเทา
// message: ปุ่มที่ส่งเป็นข้อความแทน postback เพื่อเข้าคำสั่งตรงเดียวกับที่ลูกค้าพิมพ์เอง
// urgent: ปุ่มเรื่องเร่งด่วน (ปวด บวม ฟันหลุด) สีแดงให้เห็นต่างจากปุ่มบริการ
export type ChoiceButton = {
  label: string;
  data: string;
  displayText: string;
  secondary?: boolean;
  message?: boolean;
  urgent?: boolean;
};

function choiceButton({ label, data, displayText, secondary, message, urgent }: ChoiceButton): messagingApi.FlexButton {
  return {
    type: "button",
    style: secondary ? "secondary" : "primary",
    ...(secondary ? {} : { color: urgent ? URGENT_BUTTON_COLOR : BUTTON_COLOR }),
    height: "sm",
    flex: 1,
    action: message
      ? { type: "message", label: label.slice(0, 40), text: displayText }
      : { type: "postback", label: label.slice(0, 40), data, displayText },
  };
}

// ปุ่มเยอะ (วัน เวลา) จัดเป็นตาราง แถวสุดท้ายเติมช่องว่างให้ปุ่มกว้างเท่ากัน
function buttonRows(buttons: ChoiceButton[], columns: number): messagingApi.FlexComponent[] {
  if (columns <= 1) return buttons.map(choiceButton);
  const rows: messagingApi.FlexComponent[] = [];
  for (let i = 0; i < buttons.length; i += columns) {
    const row: messagingApi.FlexComponent[] = buttons.slice(i, i + columns).map(choiceButton);
    while (row.length < columns) row.push({ type: "filler", flex: 1 });
    rows.push({ type: "box", layout: "horizontal", spacing: "sm", contents: row });
  }
  return rows;
}

// ขั้นต่างๆ ของการจองคิว: ปุ่มเล็กด้านล่าง (quick reply) ลูกค้ามักไม่เห็น จึงทำเป็นการ์ดปุ่มใหญ่ด้วย
// ข้อความคำถามเหมือนเดิมทุกตัวอักษร note คือบรรทัดที่เติมด้านบน เช่น เวลาว่างของวันที่ถาม
export function choiceCard(question: string, buttons: ChoiceButton[], columns = 1, note = ""): messagingApi.FlexMessage {
  const card: messagingApi.FlexMessage = {
    type: "flex",
    altText: question,
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [{ type: "text", text: question, wrap: true, weight: "bold", color: HEADING_COLOR }],
      },
      footer: { type: "box", layout: "vertical", spacing: "sm", contents: buttonRows(buttons, columns) },
    },
  };
  return note ? withCardNote(note, card) : card;
}

// คำตอบ FAQ ที่มีปุ่ม: ข้อความจาก Sheet ตัวปกติ (อาจยาวหลายบรรทัด) และปุ่มใหญ่แบบเดียวกับการ์ดจองคิว
// บรรทัดแรกของคำตอบ "วันเสาร์ที่ 28 พ.ย. คลินิกปิดค่ะ" ตัวหนาสีแดงเหมือนบรรทัดไม่มีคิว (เจ้าของสั่ง)
// จับเฉพาะรูปแบบที่บอทสร้างเอง คำตอบ FAQ อย่าง "ปกติคลินิกปิดวันพุธค่ะ" ไม่โดน
const CLOSED_DAY_LINE = /^วัน\S+ที่ \d{1,2} \S+ คลินิกปิดค่ะ$|^The clinic is closed on .+\.$/;

export function faqCard(text: string, buttons: ChoiceButton[]): messagingApi.FlexMessage {
  const [first, ...rest] = text.split("\n");
  const contents: messagingApi.FlexComponent[] = CLOSED_DAY_LINE.test(first)
    ? [
      { type: "text", text: first, wrap: true, size: "md", color: NO_SLOT_COLOR, weight: "bold" },
      ...(rest.length > 0 ? [{ type: "text" as const, text: rest.join("\n"), wrap: true }] : []),
    ]
    : [{ type: "text", text, wrap: true }];
  return {
    type: "flex",
    altText: text.slice(0, 1500),
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", contents },
      footer: { type: "box", layout: "vertical", spacing: "sm", contents: buttonRows(buttons, 1) },
    },
  };
}

// บรรทัดบอกว่าไม่มีคิว ("วันศุกร์… ไม่มีคิวว่างค่ะ" "เวลานี้คิวเต็มแล้วค่ะ") ตัวหนาสีแดงให้ลูกค้าเห็น (เจ้าของสั่ง)
// จับเฉพาะบรรทัดที่จบด้วยคำว่าไม่มีคิว บรรทัดอธิบาย "บริการที่ไม่อยู่ในปุ่ม… คิวเต็ม คุณหมอไม่เข้า…" ไม่เป็นสีแดง
const NO_SLOT_NOTE = /(?:ไม่มีคิวว่างค่ะ|คิวเต็มแล้วค่ะ|กรุณาเลือกเวลาใหม่ค่ะ|fully booked\.|choose another time\.)$/im;
const NO_SLOT_COLOR = "#DC2626";

// เติมบรรทัดเหนือคำถาม เช่น "เวลานี้คิวเต็มแล้วค่ะ"
export function withCardNote(note: string, card: messagingApi.FlexMessage): messagingApi.FlexMessage {
  const bubble = card.contents as messagingApi.FlexBubble;
  const body = bubble.body as messagingApi.FlexBox;
  const style = NO_SLOT_NOTE.test(note)
    ? { size: "md", color: NO_SLOT_COLOR, weight: "bold" as const }
    : { size: "sm", color: "#555555" };
  return {
    ...card,
    altText: `${note}\n${card.altText}`.slice(0, 1500),
    contents: {
      ...bubble,
      body: { ...body, contents: [{ type: "text", text: note, wrap: true, ...style }, ...body.contents] },
    },
  };
}

// การ์ดเลือกบริการแบบแบ่งหมวด (Appointment Menu V.2 ที่คุณหมอเลือก) LINE ไม่มีเมนูพับในการ์ด
// หมวดที่เปิดแสดงปุ่มบริการ หมวดที่พับแสดงแค่ชื่อ กดชื่อแล้วบอทส่งการ์ดใหม่ที่เปิดหมวดนั้น (postback toggle)
export type ServiceSection = { title: string; buttons: ChoiceButton[]; open: boolean; toggle: string };

const MENU_BG = "#F2F7F6";
const SECTION_BORDER = "#D9E5E2";

function sectionBox(section: ServiceSection): messagingApi.FlexBox {
  const header: messagingApi.FlexBox = {
    type: "box",
    layout: "horizontal",
    spacing: "md",
    alignItems: "center",
    contents: [
      { type: "box", layout: "vertical", width: "4px", height: "20px", backgroundColor: BUTTON_COLOR, cornerRadius: "2px", contents: [] },
      { type: "text", text: section.title, weight: "bold", size: "md", color: HEADING_COLOR, wrap: true, flex: 1 },
      { type: "text", text: section.open ? "▴" : "▾", size: "lg", color: BUTTON_COLOR, flex: 0 },
    ],
    ...(section.open ? {} : { action: { type: "postback" as const, label: section.title.slice(0, 20), data: section.toggle } }),
  };
  return {
    type: "box",
    layout: "vertical",
    spacing: "sm",
    backgroundColor: "#FFFFFF",
    cornerRadius: "lg",
    borderColor: SECTION_BORDER,
    borderWidth: "1px",
    paddingAll: "md",
    contents: section.open ? [header, ...section.buttons.map(choiceButton)] : [header],
  };
}

export function serviceSectionsCard(sections: ServiceSection[], other: ChoiceButton, phoneNote: string): messagingApi.FlexMessage {
  const brand = "THE H SMILE";
  const title = tr("นัดหมายบริการ", "Book an appointment");
  const lead = tr("เลือกบริการที่ต้องการนัดหมายได้เลยค่ะ", "Choose the service you'd like to book.");
  return {
    type: "flex",
    altText: `${title}\n${lead}`,
    contents: {
      type: "bubble",
      size: "mega",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        backgroundColor: MENU_BG,
        contents: [
          { type: "text", text: brand, weight: "bold", size: "sm", color: BUTTON_COLOR, align: "center" },
          { type: "text", text: title, weight: "bold", size: "xl", color: HEADING_COLOR, align: "center", wrap: true },
          { type: "text", text: lead, size: "sm", color: "#5B6B73", align: "center", wrap: true },
          ...sections.map(sectionBox),
          {
            type: "box",
            layout: "vertical",
            backgroundColor: "#FFFFFF",
            cornerRadius: "lg",
            borderColor: BUTTON_COLOR,
            borderWidth: "2px",
            paddingAll: "md",
            action: { type: "message", label: other.label.slice(0, 20), text: other.displayText },
            contents: [{ type: "text", text: other.label, weight: "bold", color: BUTTON_COLOR, align: "center", wrap: true }],
          },
          { type: "text", text: phoneNote, size: "sm", color: "#5B6B73", align: "center", wrap: true },
        ],
      },
    },
  };
}

// ขั้นขอชื่อและเบอร์ (หลังเลือกสิทธิ) แบบที่เจ้าของส่งมา: วันเวลาที่เลือก ชื่อ–นามสกุล + เบอร์ตัวหนา
// "กรุณาส่งข้อมูลในข้อความเดียว" แดงบนชมพูให้เด่นที่สุด ตัวอย่างในกรอบเทา ปุ่มยกเลิกส่ง "ยกเลิก" ซึ่งปล่อยคิวทันที
const ALERT_TEXT = "#9F1239";
const ALERT_BG = "#FDE2E7";
const SAMPLE_BG = "#EEF0F3";

export function detailsCard(date: string, time: string): messagingApi.FlexMessage {
  const title = tr("รายละเอียดการนัดหมาย", "Appointment details");
  const ask = tr("กรุณาแจ้งข้อมูลผู้เข้ารับการรักษาค่ะ", "Please tell us who the appointment is for.");
  const fields = tr("ชื่อ–นามสกุล + เบอร์โทรศัพท์", "Full name + phone number");
  const once = tr("กรุณาส่งข้อมูลในข้อความเดียว", "Please send both in one message");
  const sampleLabel = tr("ตัวอย่าง", "Example");
  const sample = tr("สมชาย ใจดี 0812345678", "John Smith 0812345678");
  const wait = tr("กรุณารอเจ้าหน้าที่ยืนยันนัดหมายอีกครั้งค่ะ", "Please wait for our staff to confirm your appointment.");
  const line = (icon: string, text: string): messagingApi.FlexBox => ({
    type: "box",
    layout: "horizontal",
    spacing: "md",
    contents: [
      { type: "text", text: icon, flex: 0, size: "lg" },
      { type: "text", text, size: "lg", color: "#1F2937", wrap: true, flex: 1 },
    ],
  });
  return {
    type: "flex",
    altText: [title, `📅 ${date}`, `🕒 ${time}`, ask, fields, `🔴 ${once}`, `${sampleLabel}: ${sample}`, wait].join("\n"),
    contents: {
      type: "bubble",
      size: "mega",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          { type: "text", text: title, weight: "bold", size: "xl", color: HEADING_COLOR, wrap: true },
          line("📅", date),
          line("🕒", time),
          { type: "separator", margin: "md" },
          { type: "text", text: ask, size: "sm", color: "#374151", wrap: true, margin: "md" },
          { type: "text", text: fields, weight: "bold", size: "lg", color: HEADING_COLOR, wrap: true },
          {
            type: "box",
            layout: "vertical",
            backgroundColor: ALERT_BG,
            cornerRadius: "md",
            paddingAll: "md",
            contents: [{ type: "text", text: once, weight: "bold", color: ALERT_TEXT, align: "center", wrap: true }],
          },
          { type: "text", text: sampleLabel, size: "xs", color: "#6B7280" },
          {
            type: "box",
            layout: "vertical",
            backgroundColor: SAMPLE_BG,
            cornerRadius: "md",
            paddingAll: "md",
            margin: "none",
            contents: [{ type: "text", text: sample, weight: "bold", color: "#111827", wrap: true }],
          },
          { type: "text", text: wait, size: "xs", color: "#4B5563", wrap: true },
        ],
      },
      footer: {
        type: "box",
        layout: "vertical",
        contents: [{
          type: "button",
          style: "secondary",
          height: "sm",
          action: { type: "message", label: tr("ยกเลิกการจอง", "Cancel booking"), text: tr("ยกเลิก", "cancel") },
        }],
      },
    },
  };
}

// ยืนยันข้อมูลคนไข้ที่บอทจำได้หรือเพิ่งกรอก (เจ้าของสั่ง 2026-12): ปุ่มแรกเป็นปุ่มหลักสีเดียวกับปุ่มจอง ที่เหลือสีเทา
export function confirmDetailsCard(
  date: string,
  time: string,
  name: string,
  phone: string,
  buttons: ChoiceButton[],
): messagingApi.FlexMessage {
  const title = tr("รายละเอียดการนัดหมาย", "Appointment details");
  const bookingFor = tr("จองในนาม", "Booking for");
  const shownName = politeName(name);
  const phoneLine = tr(`เบอร์โทรศัพท์ ${phone}`, `Phone ${phone}`);
  const ask = tr("ใช่ไหมคะ", "Is this correct?");
  const line = (icon: string, text: string): messagingApi.FlexBox => ({
    type: "box",
    layout: "horizontal",
    spacing: "md",
    contents: [
      { type: "text", text: icon, flex: 0, size: "lg" },
      { type: "text", text, size: "lg", color: "#1F2937", wrap: true, flex: 1 },
    ],
  });
  return {
    type: "flex",
    altText: [title, `📅 ${date}`, `🕒 ${time}`, `${bookingFor} ${shownName}`, phoneLine, ask].join("\n"),
    contents: {
      type: "bubble",
      size: "mega",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          { type: "text", text: title, weight: "bold", size: "xl", color: HEADING_COLOR, wrap: true },
          line("📅", date),
          line("🕒", time),
          { type: "separator", margin: "md" },
          { type: "text", text: bookingFor, size: "sm", color: "#374151", margin: "md" },
          { type: "text", text: shownName, weight: "bold", size: "lg", color: HEADING_COLOR, wrap: true },
          { type: "text", text: phoneLine, size: "md", color: "#1F2937", wrap: true },
          { type: "text", text: ask, size: "md", weight: "bold", color: "#1F2937" },
        ],
      },
      footer: { type: "box", layout: "vertical", spacing: "sm", contents: buttonRows(buttons, 1) },
    },
  };
}

// ชื่อที่มีคำนำหน้าอยู่แล้ว (ด.ญ. นาย Mr.) ไม่เติม "คุณ" ซ้ำ ตามรูปในคู่มือการจอง v2.1
const TITLE_PREFIX = /^(?:คุณ|ด\.\s?[ชญ]\.|เด็ก(?:ชาย|หญิง)|นาย|นาง|น\.ส\.|ดร\.|(?:mr|mrs|ms|miss|dr)\b)/i;
export const politeName = (name: string): string => (TITLE_PREFIX.test(name) || isEn() ? name : `คุณ${name}`);

// ปุ่มที่ข้อความขึ้นบรรทัดใหม่ได้ ชื่อยาวแสดงครบ (ปุ่มปกติของ LINE ตัดข้อความยาว) หน้าตาเหมือนปุ่มรองสีเทา
function wrapButton({ label, data, displayText, secondary, message }: ChoiceButton): messagingApi.FlexBox {
  return {
    type: "box",
    layout: "vertical",
    backgroundColor: secondary ? "#FFFFFF" : SAMPLE_BG,
    borderColor: "#D1D5DB",
    borderWidth: secondary ? "1px" : "none",
    cornerRadius: "md",
    paddingAll: "md",
    action: message
      ? { type: "message", label: label.slice(0, 20), text: displayText }
      : { type: "postback", label: label.slice(0, 20), data, displayText },
    contents: [{ type: "text", text: label, weight: "bold", color: "#1F2937", align: "center", wrap: true }],
  };
}

// บัญชีที่จองให้หลายคน ถามก่อนว่าครั้งนี้จองให้ใคร (คู่มือการจอง v2.1 ข้อ 3) ไม่เลือกคนล่าสุดให้เอง
export function pickPatientCard(
  date: string,
  time: string,
  question: string,
  people: ChoiceButton[],
  others: ChoiceButton[],
): messagingApi.FlexMessage {
  const title = tr("รายละเอียดการนัดหมาย", "Appointment details");
  const line = (icon: string, text: string): messagingApi.FlexBox => ({
    type: "box",
    layout: "horizontal",
    spacing: "md",
    contents: [
      { type: "text", text: icon, flex: 0, size: "lg" },
      { type: "text", text, size: "lg", color: "#1F2937", wrap: true, flex: 1 },
    ],
  });
  return {
    type: "flex",
    altText: [title, `📅 ${date}`, `🕒 ${time}`, question, ...people.map(({ label }) => `• ${label}`)].join("\n"),
    contents: {
      type: "bubble",
      size: "mega",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          { type: "text", text: title, weight: "bold", size: "xl", color: HEADING_COLOR, wrap: true },
          line("📅", date),
          line("🕒", time),
          { type: "separator", margin: "md" },
          { type: "text", text: question, size: "md", weight: "bold", color: "#1F2937", wrap: true, margin: "md" },
        ],
      },
      footer: { type: "box", layout: "vertical", spacing: "sm", contents: [...people, ...others].map(wrapButton) },
    },
  };
}

export function handoffCard(): messagingApi.FlexMessage {
  const reply = tr(HANDOFF_REPLY, HANDOFF_REPLY_EN);
  return {
    type: "flex",
    altText: reply,
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          { type: "text", text: reply, wrap: true, weight: "bold" },
          {
            type: "text",
            text: tr(`หากเร่งด่วน โทรได้ที่ ${CLINIC_PHONE} ค่ะ`, `If it's urgent, please call ${CLINIC_PHONE}.`),
            wrap: true,
            size: "sm",
            color: "#666666",
          },
        ],
      },
      footer: {
        type: "box",
        layout: "vertical",
        contents: [{
          type: "button",
          style: "primary",
          color: BUTTON_COLOR,
          action: { type: "uri", label: tr("โทรหาคลินิก", "Call the clinic"), uri: CLINIC_PHONE_URI },
        }],
      },
    },
  };
}
