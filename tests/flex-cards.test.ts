import assert from "node:assert/strict";
import { test } from "node:test";
import type { messagingApi } from "@line/bot-sdk";
import { choiceCard, withCardNote } from "../lib/flex-cards";

const noteStyle = (note: string) => {
  const card = withCardNote(note, choiceCard("ต้องการนัดบริการใดคะ", [{ label: "ขูดหินปูน", data: "a=x", displayText: "ขูดหินปูน" }]));
  const body = (card.contents as messagingApi.FlexBubble).body as messagingApi.FlexBox;
  return body.contents[0] as messagingApi.FlexText;
};

test("withCardNote: lines saying there are no slots are bold red", () => {
  for (const note of [
    "วันศุกร์ที่ 27 พ.ย. ไม่มีคิวว่างค่ะ", "วันนี้คิวเต็มแล้วค่ะ", "ช่วงนี้คิวเต็มแล้วค่ะ", "Sorry, Friday 27 Nov is fully booked.",
  ]) {
    assert.equal(noteStyle(note).color, "#DC2626", note);
    assert.equal(noteStyle(note).weight, "bold", note);
  }
});

test("withCardNote: explanations and other notes stay grey", () => {
  for (const note of [
    "บริการที่ไม่อยู่ในปุ่มด้านล่าง วันจันทร์ที่ 30 พ.ย. คิวเต็ม คุณหมอไม่เข้า หรือต้องจองล่วงหน้ามากกว่านี้ค่ะ",
    "Services not listed below are fully booked on Monday 30 Nov, or need to be booked further ahead.",
    "กันคิววันจันทร์ที่ 30 พ.ย. เวลา 10:00 น. ไว้ให้แล้วค่ะ",
  ]) {
    assert.notEqual(noteStyle(note).color, "#DC2626", note);
  }
});
