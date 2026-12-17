import assert from "node:assert/strict";
import { test } from "node:test";
import type { messagingApi } from "@line/bot-sdk";
import { withLang } from "../lib/i18n";
import { isServiceMenuRequest, MenuItem, serviceDetailCard, serviceMenuCard } from "../lib/service-menu";

test("isServiceMenuRequest: asking for the list of services", () => {
  for (const text of [
    "มีบริการอะไรบ้าง", "มีบริการอะไรบ้างคะ", "บริการมีอะไรบ้าง", "ขอดูบริการ", "ดูบริการ", "เมนูบริการ", "บริการทั้งหมด",
    "บริการของคลินิก", "What services do you offer and how much?", "services",
  ]) {
    assert.equal(isServiceMenuRequest(text), true, text);
  }
});

test("isServiceMenuRequest: other questions are not the menu", () => {
  for (const text of ["มีบริการจัดฟันไหม", "บริการฟอกสีฟันราคาเท่าไหร่", "จองคิว", "ราคารากฟันเทียม", "Do you offer veneers?"]) {
    assert.equal(isServiceMenuRequest(text), false, text);
  }
});

const ITEMS: MenuItem[] = [
  { icon: "😁", title: "จัดฟัน", subtitle: "จัดฟันโลหะ · จัดฟันใส", question: "ขอรายละเอียดการจัดฟัน", titleEn: "Braces", subtitleEn: "Metal · Clear aligners" },
  { icon: "🔩", title: "รากฟันเทียม", subtitle: "", question: "รากฟันเทียม", titleEn: "", subtitleEn: "" },
];

const rowsOf = (card: messagingApi.FlexMessage) => {
  const body = (card.contents as messagingApi.FlexBubble).body as messagingApi.FlexBox;
  const list = body.contents.at(-1) as messagingApi.FlexBox;
  return list.contents.filter((c): c is messagingApi.FlexBox => c.type === "box");
};

test("serviceMenuCard: Thai rows send the FAQ question", () => {
  const rows = rowsOf(serviceMenuCard(ITEMS));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].action, { type: "message", label: "จัดฟัน", text: "ขอรายละเอียดการจัดฟัน" });
});

test("serviceMenuCard: English rows show English titles and post the Thai question", () => {
  const card = withLang("en", () => serviceMenuCard(ITEMS));
  const rows = rowsOf(card);
  const action = rows[0].action as messagingApi.PostbackAction;
  assert.equal(action.displayText, "Braces");
  assert.equal(new URLSearchParams(action.data).get("q"), "ขอรายละเอียดการจัดฟัน");
  assert.equal((rows[1].action as messagingApi.PostbackAction).displayText, "รากฟันเทียม");
});

test("serviceMenuCard: an https icon is drawn as an image, an emoji as text", () => {
  const url = "https://thehsmilelinebotai.vercel.app/service-icons/braces.png";
  const rows = rowsOf(serviceMenuCard([{ ...ITEMS[0], icon: url }, ITEMS[1]]));
  const iconIn = (row: messagingApi.FlexBox) => ((row.contents[0] as messagingApi.FlexBox).contents[0]);
  assert.deepEqual(iconIn(rows[0]), { type: "image", url, size: "28px", aspectMode: "fit" });
  assert.equal((iconIn(rows[1]) as messagingApi.FlexText).text, "🔩");
});

test("serviceDetailCard: header, styled lines and buttons in the menu's colours", () => {
  const detail = { icon: "😁", title: "จัดฟัน", subtitle: "ปรึกษา ปรับเครื่องมือ" };
  const body = "🦷 โปรโมชันจัดฟัน\n\n💚 โปร A\n• เดือนที่ 1: 4,999\n• ผ่อน 0%";
  const choices = [
    { label: "ขอรายละเอียด", data: "", displayText: "ขอรายละเอียดการจัดฟัน", message: true },
    { label: "📅 จองคิว", data: "", displayText: "นัดปรึกษาจัดฟัน", message: true },
    { label: "↩️ กลับ", data: "", displayText: "มีบริการอะไรบ้าง", message: true },
  ];
  const card = serviceDetailCard(detail, body, choices);
  const bubble = card.contents as messagingApi.FlexBubble;
  const lines = ((bubble.body as messagingApi.FlexBox).contents.at(-1) as messagingApi.FlexBox).contents as messagingApi.FlexText[];
  assert.deepEqual(lines.map((l) => [l.text, l.weight, l.margin]), [
    ["🦷 โปรโมชันจัดฟัน", "bold", "none"],
    ["💚 โปร A", "bold", "lg"],
    ["• เดือนที่ 1: 4,999", "regular", "xs"],
    ["• ผ่อน 0%", "regular", "xs"],
  ]);
  const buttons = (bubble.footer as messagingApi.FlexBox).contents as messagingApi.FlexButton[];
  assert.deepEqual(buttons.map((b) => [b.style, (b.action as messagingApi.MessageAction).text]), [
    ["primary", "นัดปรึกษาจัดฟัน"],
    ["secondary", "ขอรายละเอียดการจัดฟัน"],
    ["secondary", "มีบริการอะไรบ้าง"],
  ]);
});

test("serviceDetailCard: no booking button in the answer adds one; English labels", () => {
  const card = withLang("en", () => serviceDetailCard({ icon: "", title: "Braces", subtitle: "" }, "Promo A", []));
  const buttons = ((card.contents as messagingApi.FlexBubble).footer as messagingApi.FlexBox).contents as messagingApi.FlexButton[];
  assert.deepEqual(buttons.map((b) => (b.action as messagingApi.MessageAction).text), ["Book appointment", "Our services"]);
  assert.equal(isServiceMenuRequest("Our services"), true);
});
