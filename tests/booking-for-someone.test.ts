import assert from "node:assert/strict";
import { test } from "node:test";
import { bookingForSomeoneElse } from "../lib/booking";

test("bookingForSomeoneElse: booking for a family member", () => {
  for (const text of ["จองขูดหินปูนให้ลูกค่ะ", "อยากนัดให้คุณแม่", "คราวก่อนจองให้ลูกค่ะ รอบนี้คุณแม่จะไปเอง", "book a cleaning for my son"]) {
    assert.equal(bookingForSomeoneElse(text), true, text);
  }
});

test("bookingForSomeoneElse: ordinary booking messages", () => {
  for (const text of ["จองคิว", "อยากนัดขูดหินปูนพรุ่งนี้", "ขอนัดให้หน่อยค่ะ", "จองให้ตามเวลาเดิม", "book an appointment"]) {
    assert.equal(bookingForSomeoneElse(text), false, text);
  }
});
