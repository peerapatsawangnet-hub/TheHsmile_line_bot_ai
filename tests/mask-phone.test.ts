import assert from "node:assert/strict";
import { test } from "node:test";
import { maskPhone, phonesIn } from "../lib/booking";
import { politeName } from "../lib/flex-cards";

test("maskPhone: Thai numbers keep the first two and last four digits", () => {
  assert.equal(maskPhone("0812345678"), "08X-XXX-5678");
  assert.equal(maskPhone("021234567"), "02X-XXX-4567");
});

test("maskPhone: foreign numbers show only the last four digits", () => {
  assert.equal(maskPhone("+447700900123"), "+XXX-XXX-0123");
});

test("phonesIn: every distinct number, the rest keeps the name", () => {
  const { phones, rest } = phonesIn("สมชาย ใจดี 081-234-5678 หรือ 0898765432");
  assert.deepEqual(phones, ["0812345678", "0898765432"]);
  assert.match(rest, /สมชาย ใจดี/);
  assert.doesNotMatch(rest, /\d/);
  assert.deepEqual(phonesIn("0812345678 0812345678").phones, ["0812345678"]);
  assert.deepEqual(phonesIn("สมชาย").phones, []);
});

test("politeName: no extra คุณ before a title", () => {
  assert.equal(politeName("สมชาย ใจดี"), "คุณสมชาย ใจดี");
  assert.equal(politeName("ด.ญ. สมฤดี ใจดี"), "ด.ญ. สมฤดี ใจดี");
  assert.equal(politeName("นางสาวสมใจ"), "นางสาวสมใจ");
});
