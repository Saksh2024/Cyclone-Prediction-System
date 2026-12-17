// Host-side test of parseSeconds() from firmware/esp32_sensor_telemetry.ino.
// run.js copies the function out of the sketch into build/parse_seconds.inc, so this tests the
// real firmware source, not a copy kept here.
#include <cstdio>

#include "arduino_shim.h"
#include "parse_seconds.inc"

static int checks = 0, failures = 0;

// Expect parseSeconds(text) to accept and give `want`.
static void accepts(const char* label, const char* text, uint32_t want) {
  uint32_t out = 777;   // a value no case should leave behind
  bool ok = parseSeconds(String(text), out);
  checks++;
  if (!ok || out != want) {
    failures++;
    std::printf("FAIL %-28s accepted=%d out=%u (wanted accept, %u)\n", label, ok, out, want);
  }
}

// Expect parseSeconds(text) to reject it and leave `out` untouched.
static void rejects(const char* label, const char* text) {
  uint32_t out = 777;
  bool ok = parseSeconds(String(text), out);
  checks++;
  if (ok || out != 777) {
    failures++;
    std::printf("FAIL %-28s accepted=%d out=%u (wanted reject, out untouched)\n", label, ok, out);
  }
}

int main() {
  // what the database sends back
  accepts("null (alarm off)", "null", 0);
  accepts("zero", "0", 0);
  accepts("epoch seconds", "1797517380", 1797517380u);
  accepts("largest uint32", "4294967295", 4294967295u);
  accepts("surrounding whitespace", " \r\n 1797517380 \r\n", 1797517380u);
  accepts("null with whitespace", "null\n", 0);
  accepts("leading zeros", "000123", 123);

  // things that must never switch the buzzer on
  rejects("empty body", "");
  rejects("only whitespace", "   ");
  rejects("quoted number", "\"1797517380\"");
  rejects("negative", "-5");
  rejects("decimal", "1797517380.5");
  rejects("exponent", "1e9");
  rejects("trailing letter", "123a");
  rejects("boolean", "true");
  rejects("NULL uppercase", "NULL");
  rejects("object (error reply)", "{\"error\":\"Permission denied\"}");
  rejects("html error page", "<html>404</html>");
  rejects("11 digits", "12345678901");
  rejects("just above uint32", "4294967296");
  rejects("10 digits above uint32", "9999999999");
  rejects("two numbers", "12 34");

  std::printf("parseSeconds: %d checks, %d failed\n", checks, failures);
  return failures == 0 ? 0 : 1;
}
