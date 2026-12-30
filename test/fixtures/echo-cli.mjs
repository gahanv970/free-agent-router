#!/usr/bin/env node
// Deterministic mock CLI used by test/router.test.mjs.
const args = process.argv.slice(2);

if (args.includes('--version')) {
  console.log('mock-cli 1.2.3');
  process.exit(0);
}

const mode = args[0] || '';
const second = args[1];

if (mode === '--rate-limit') {
  console.error('429 Too Many Requests');
  process.exit(1);
}

if (mode === '--error') {
  console.error('mock backend crashed');
  process.exit(2);
}

if (mode === '--empty') {
  process.exit(0);
}

if (mode === '--sleep') {
  setTimeout(() => {
    console.log('slept');
    process.exit(0);
  }, Number(second || 500));
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    if (mode === '--json') {
      console.log(JSON.stringify({ result: { text: `json:${second || 'none'}:${input.trim()}` }, meta: { ok: true } }));
    } else {
      console.log(`echo:${second || 'none'}:${input.trim()}`);
    }
  });
}
