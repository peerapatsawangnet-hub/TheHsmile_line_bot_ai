import { AsyncLocalStorage } from "node:async_hooks";

// ภาษาของลูกค้าที่กำลังตอบ ไทยเป็นค่าเริ่มต้น ข้อความไทยเดิมไม่เปลี่ยน ภาษาอังกฤษเพิ่มคู่กันผ่าน tr()
// เก็บใน AsyncLocalStorage ของแต่ละ event จึงไม่ต้องส่ง lang ผ่านทุกฟังก์ชัน และไม่ใช่ที่เก็บสถานะถาวร
export type Lang = "th" | "en";

const store = new AsyncLocalStorage<Lang>();

export function withLang<T>(lang: Lang, fn: () => T): T {
  return store.run(lang, fn);
}

export const currentLang = (): Lang => store.getStore() ?? "th";
export const isEn = (): boolean => currentLang() === "en";

export function tr(th: string, en: string): string {
  return isEn() ? en : th;
}

export const parseLang = (value: string | null | undefined): Lang => (value === "en" ? "en" : "th");

// ข้อความที่ไม่มีอักษรไทยเลยและมีคำภาษาอังกฤษอย่างน้อยสองคำ ถือว่าลูกค้าเขียนภาษาอังกฤษ (ตอบข้อความนั้นเป็นอังกฤษ)
// คำเดียวอย่าง "ok" "hi" "BTS" ไม่นับ คนไทยพิมพ์บ่อย
export function looksEnglish(text: string): boolean {
  return !/[฀-๿]/.test(text) && /[a-z]{2,}[\s,.!?]+[a-z]{2,}/i.test(text);
}

// ลูกค้ากดแถบ "English" / "ภาษาไทย" ใน Rich Menu หรือพิมพ์ขอเปลี่ยนภาษาเอง
// รับเฉพาะข้อความสั้นที่ทั้งข้อความเป็นการขอเปลี่ยนภาษา เช่น "ขอภาษาไทย" "พูดไทยได้ไหมคะ" "english please"
// ข้อความยาวที่แค่มีคำว่าไทยหรืออังกฤษ (เช่น "บัตรทองคนไทยใช้ได้ไหม") ไม่นับ
const LANG_PREFIX =
  "(?:ขอ|รบกวน|อยากได้|อยาก|ช่วย|เปลี่ยน|สลับ|กลับ|พูด|ตอบ|คุย|ใช้|เอา|อ่าน|แปล|เป็น|ภาษา" +
  "|do|can|could|would|you|please|pls|i|want|need|switch|change|speak|talk|reply|answer|write|use|back|to|in|the|language)*";
const LANG_SUFFIX =
  "(?:ภาษา|ได้|แทน|ดีกว่า|เถอะ|หน่อย|ด้วย|นะ|ค่ะ|คะ|ค่า|ครับ|คับ|ค้าบ|จ้า|จ้ะ|ไหม|มั้ย|มั๊ย|ไม๊|ป่าว|เปล่า|หรือเปล่า|เลย" +
  "|language|version|menu|please|pls|plz|thanks|thank|you|ka|kha|krub|khrap)*";
const TH_WORD = "(?:ไทย|thai)";
const EN_WORD = "(?:อังกฤษ|อังกฤด|อังกิด|อิงลิช|อิงลิส|english|eng|en)";
const SWITCH_TH = new RegExp(`^${LANG_PREFIX}${TH_WORD}${LANG_SUFFIX}$`);
const SWITCH_EN = new RegExp(`^${LANG_PREFIX}${EN_WORD}${LANG_SUFFIX}$`);
// "ไม่เข้าใจภาษาอังกฤษ" = ขอภาษาไทย, "I don't speak Thai" = ขอภาษาอังกฤษ
const WHO = "(?:ฉัน|หนู|ผม|เรา|แม่|ป้า|ยาย|ลุง|พี่)?";
const NO_EN = new RegExp(
  `^${WHO}(?:(?:ไม่เข้าใจ|ไม่รู้|ไม่ถนัด|อ่านไม่ออก)(?:ภาษา)?${EN_WORD}|(?:อ่าน|ฟัง|พูด)(?:ภาษา)?${EN_WORD}(?:ไม่ออก|ไม่ได้|ไม่เป็น|ไม่เข้าใจ|ไม่เก่ง))${LANG_SUFFIX}$`,
);
const NO_TH = new RegExp(`^(?:sorry)?i?(?:dont|donot|cant|cannot|no)(?:speak|read|understand|write)?${TH_WORD}${LANG_SUFFIX}$`);

export function languageSwitch(message: string): Lang | null {
  const compact = message.toLowerCase().replace(/[^\p{L}\p{M}]/gu, "");
  if (!compact || compact.length > 40) return null;
  if (NO_EN.test(compact)) return "th";
  if (NO_TH.test(compact)) return "en";
  if (SWITCH_TH.test(compact)) return "th";
  if (SWITCH_EN.test(compact)) return "en";
  return null;
}
