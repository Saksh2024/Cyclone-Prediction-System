// Just enough of the Arduino String class for parseSeconds to compile on a PC.
// Mirrors the behaviour the firmware relies on: trim() removes leading and trailing whitespace,
// == compares with a C string, [] and length() read characters.
#pragma once
#include <cctype>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <string>

class String {
 public:
  String(const char* s = "") : s_(s) {}
  void trim() {
    size_t b = 0, e = s_.size();
    while (b < e && std::isspace((unsigned char)s_[b])) b++;
    while (e > b && std::isspace((unsigned char)s_[e - 1])) e--;
    s_ = s_.substr(b, e - b);
  }
  unsigned int length() const { return (unsigned int)s_.size(); }
  char operator[](unsigned int i) const { return s_[i]; }
  bool operator==(const char* o) const { return s_ == o; }
  const char* c_str() const { return s_.c_str(); }

 private:
  std::string s_;
};
