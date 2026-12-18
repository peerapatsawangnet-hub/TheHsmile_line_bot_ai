import assert from "node:assert/strict";
import { test } from "node:test";
import { maskPhone } from "../lib/booking";

test("maskPhone: Thai numbers keep the first two and last four digits", () => {
  assert.equal(maskPhone("0812345678"), "08X-XXX-5678");
  assert.equal(maskPhone("021234567"), "02X-XXX-4567");
});

test("maskPhone: foreign numbers show only the last four digits", () => {
  assert.equal(maskPhone("+447700900123"), "+XXX-XXX-0123");
});
