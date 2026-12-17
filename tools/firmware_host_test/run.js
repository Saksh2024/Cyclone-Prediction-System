#!/usr/bin/env node
// Builds and runs the host-side test of parseSeconds() from the firmware sketch. Needs a C++
// compiler on the PATH (g++, clang++ or zig), or set CXX, for example:
//   CXX="python -m ziglang c++" node tools/firmware_host_test/run.js
// The function is copied out of the sketch at build time, so the sketch itself is what is tested.
// Exit codes: 0 all checks passed, 1 a check failed, 2 the test could not be built or run.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const here = __dirname;
const sketch = path.join(here, '..', '..', 'firmware', 'esp32_sensor_telemetry.ino');
const build = path.join(here, 'build');
const exe = path.join(build, process.platform === 'win32' ? 'parse_seconds_test.exe' : 'parse_seconds_test');

function extractFunction(source, header) {
  const start = source.indexOf(header);
  if (start < 0) throw new Error(`"${header}" not found in the sketch`);
  const end = source.indexOf('\n}\n', start);   // the sketch closes top-level functions with "}" in column 0
  if (end < 0) throw new Error(`end of ${header} not found`);
  return source.slice(start, end + 3);
}

function findCompiler() {
  const candidates = process.env.CXX ? [process.env.CXX] : ['g++', 'clang++', 'c++', 'zig c++'];
  for (const c of candidates) {
    const probe = spawnSync(`${c} --version`, { shell: true, encoding: 'utf8' });
    if (probe.status === 0) return c;
  }
  return null;
}

function fail(msg) {
  console.error(`firmware host test: ${msg}`);
  process.exit(2);
}

let fn;
try {
  fn = extractFunction(fs.readFileSync(sketch, 'utf8').replace(/\r\n/g, '\n'),
    'bool parseSeconds(String text, uint32_t& out) {');
} catch (e) { fail(e.message); }

fs.mkdirSync(build, { recursive: true });
fs.writeFileSync(path.join(build, 'parse_seconds.inc'), fn);

const cxx = findCompiler();
if (!cxx) fail('no C++ compiler found (tried g++, clang++, c++, zig c++); install one or set CXX');

const compile = spawnSync(
  `${cxx} -std=c++17 -Wall -Wextra -I"${here}" -I"${build}" "${path.join(here, 'parse_seconds_test.cpp')}" -o "${exe}"`,
  { shell: true, encoding: 'utf8' });
if (compile.status !== 0) fail(`compile failed:\n${compile.stdout}${compile.stderr}`);
if (compile.stderr.trim()) console.error(compile.stderr.trim());   // warnings

const run = spawnSync(`"${exe}"`, { shell: true, encoding: 'utf8' });
process.stdout.write(run.stdout);
process.stderr.write(run.stderr);
process.exit(run.status === 0 ? 0 : run.status === 1 ? 1 : 2);
