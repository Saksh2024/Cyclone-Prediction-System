// A stand-in for the Telegram Bot API, for demos with the Firebase emulator: it prints every
// message the cloud function would have sent and sends nothing anywhere.
//
//   node tools/mock_telegram.js            (listens on 127.0.0.1:9999)
//
// The emulator reads TELEGRAM_API_BASE=http://127.0.0.1:9999 from
// cloud_functions/functions/.env.local (see cloud_functions/emulator_test/e2e.js).

const http = require('http');
const port = Number(process.env.PORT || 9999);

http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let text = body;
    try { text = JSON.parse(body).text; } catch (_) { /* print the raw body */ }
    console.log(`\n--- message ${new Date().toISOString()} ---\n${text}`);
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ok":true}');
  });
}).listen(port, '127.0.0.1', () => console.log(`mock Telegram listening on 127.0.0.1:${port}`));
