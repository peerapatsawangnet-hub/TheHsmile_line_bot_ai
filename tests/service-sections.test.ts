import assert from "node:assert/strict";
import { test } from "node:test";
import type { messagingApi } from "@line/bot-sdk";
import type { Service } from "../lib/booking-config";
import { serviceChoiceMessage } from "../lib/booking";
import { withLang } from "../lib/i18n";

const svc = (name: string, category: string, group = "", extra: Partial<Service> = {}): Service => ({
  name, minutes: 15, needsDoctor: false, acceptsRights: true, rights: ["gold", "sso", "self"], group, category, categoryEn: "", bookingNote: "",
  minDaysAhead: 0, nameEn: "", groupEn: "", bookingNoteEn: "", ...extra,
});

const SERVICES = [
  svc("ขูดหินปูน", "ตรวจและรักษาทั่วไป"),
  svc("ถอนฟันธรรมดา", "ตรวจและรักษาทั่วไป", "ถอนฟัน / ผ่าฟันคุด"),
  svc("ผ่าฟันคุด", "ตรวจและรักษาทั่วไป", "ถอนฟัน / ผ่าฟันคุด"),
  svc("ปรึกษาจัดฟัน", "ทันตกรรมจัดฟัน", "", { categoryEn: "Orthodontics" }),
  svc("ฟอกสีฟัน Coolight", "ฟอกสีฟัน / วีเนียร์ / ทันตกรรมสวยงาม"),
  svc("ตัดไหม", ""),
];

type Box = messagingApi.FlexBox;
const sections = (m: messagingApi.Message) => {
  const body = ((m as messagingApi.FlexMessage).contents as messagingApi.FlexBubble).body as Box;
  return body.contents.filter((c): c is Box => c.type === "box" && c.borderColor !== undefined && (c.contents[0] as Box).layout === "horizontal");
};
const titleOf = (b: Box) => ((b.contents[0] as Box).contents[1] as messagingApi.FlexText).text;
const buttonsOf = (b: Box) => b.contents.slice(1).map((c) => ((c as messagingApi.FlexButton).action as messagingApi.PostbackAction).label);

test("serviceChoiceMessage: categories as sections, first two open, the rest folded", () => {
  const list = sections(serviceChoiceMessage(SERVICES));
  assert.deepEqual(list.map(titleOf), ["ตรวจและรักษาทั่วไป", "ทันตกรรมจัดฟัน", "ฟอกสีฟัน / วีเนียร์ / ทันตกรรมสวยงาม", "อื่น ๆ"]);
  assert.deepEqual(buttonsOf(list[0]), ["ขูดหินปูน", "ถอนฟัน / ผ่าฟันคุด"]);
  assert.deepEqual(buttonsOf(list[1]), ["ปรึกษาจัดฟัน"]);
  assert.deepEqual(buttonsOf(list[2]), []);
  const toggle = (list[2].contents[0] as Box).action as messagingApi.PostbackAction;
  assert.equal(new URLSearchParams(toggle.data).get("a"), "cat");
  assert.equal(new URLSearchParams(toggle.data).get("c"), "ฟอกสีฟัน / วีเนียร์ / ทันตกรรมสวยงาม");
  assert.equal((list[0].contents[0] as Box).action, undefined);
});

test("serviceChoiceMessage: tapping a folded section opens only that one; date carried", () => {
  const list = sections(serviceChoiceMessage(SERVICES, { date: "2026-12-24" }, "-"));
  assert.deepEqual(list.map((b) => b.contents.length > 1), [false, false, false, true]);
  assert.deepEqual(buttonsOf(list[3]), ["ตัดไหม"]);
  const data = ((list[3].contents[1] as messagingApi.FlexButton).action as messagingApi.PostbackAction).data;
  assert.equal(new URLSearchParams(data).get("pd"), "2026-12-24");
});

test("serviceChoiceMessage: English titles; no category column keeps the old card", () => {
  const en = sections(withLang("en", () => serviceChoiceMessage(SERVICES)));
  assert.equal(titleOf(en[1]), "Orthodontics");
  const flat = serviceChoiceMessage(SERVICES.map((s) => ({ ...s, category: "" })));
  assert.ok((flat as messagingApi.FlexMessage).altText.startsWith("ต้องการนัดบริการใดคะ"));
});
