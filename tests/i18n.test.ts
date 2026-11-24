import assert from "node:assert/strict";
import { test } from "node:test";
import { languageSwitch, looksEnglish } from "../lib/i18n";

test("languageSwitch: ways customers ask for Thai", () => {
  for (const text of [
    "ภาษาไทย", "ไทย", "Thai", "ขอภาษาไทย", "ขอภาษาไทยค่ะ", "ขอเป็นภาษาไทย", "ขอไทยหน่อยค่ะ", "เปลี่ยนเป็นภาษาไทย",
    "เปลี่ยนภาษาไทยได้ไหมคะ", "กลับเป็นภาษาไทย", "พูดไทยได้ไหม", "พูดภาษาไทยได้มั้ยคะ", "ตอบเป็นภาษาไทยนะคะ",
    "ภาษาไทยค่ะ", "ไทยครับ", "เอาภาษาไทย", "ขอ ภาษา ไทย ค่ะ 🙏", "ภาษาไทย!!", "Thai please", "Thai language",
    "ไม่เข้าใจภาษาอังกฤษ", "อ่านภาษาอังกฤษไม่ออกค่ะ", "หนูอ่านอังกฤษไม่ออก", "ไม่รู้ภาษาอังกฤษ",
  ]) {
    assert.equal(languageSwitch(text), "th", text);
  }
});

test("languageSwitch: ways customers ask for English", () => {
  for (const text of [
    "English", "english", "Eng", "EN", "English please", "English, please!", "Can you speak English?", "Do you speak English",
    "Switch to English", "Change language to English", "in English please", "ภาษาอังกฤษ", "ขอภาษาอังกฤษ",
    "เปลี่ยนเป็นภาษาอังกฤษค่ะ", "พูดอังกฤษได้ไหม", "I don't speak Thai", "I can't read Thai", "No Thai please",
  ]) {
    assert.equal(languageSwitch(text), "en", text);
  }
});

test("languageSwitch: other messages are not a language switch", () => {
  for (const text of [
    "บัตรทองคนไทยใช้ได้ไหม", "คนไทยราคาเท่าไหร่", "สวัสดีค่ะ", "จองคิว", "ขอแอดมิน", "Thank you", "Thanks", "OK",
    "Book appointment", "How much are braces?", "Can you open on Sunday?", "ต่างชาติราคาเดียวกับคนไทยไหม",
    "อยากทำฟันที่คลินิกนี้แต่พูดอังกฤษนิดหน่อยได้ไหมคะ มีคุณหมอพูดอังกฤษไหม",
  ]) {
    assert.equal(languageSwitch(text), null, text);
  }
});

test("looksEnglish: at least two English words and no Thai", () => {
  assert.equal(looksEnglish("How much is scaling?"), true);
  assert.equal(looksEnglish("ok"), false);
  assert.equal(looksEnglish("ราคา scaling"), false);
});
