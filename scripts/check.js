'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const serverCheck = spawnSync(process.execPath, ['--check', 'server.js'], { encoding: 'utf8' });
if (serverCheck.status !== 0) {
  process.stderr.write(serverCheck.stderr || serverCheck.stdout);
  process.exit(serverCheck.status || 1);
}

const html = fs.readFileSync('index.html', 'utf8');
const scripts = [...html.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)]
  .map((match) => match[1])
  .filter((source) => source.trim());
if (scripts.length === 0) throw new Error('No inline game scripts were found in index.html.');
for (let i = 0; i < scripts.length; i++) {
  new vm.Script(scripts[i], { filename: 'index.html:inline-script-' + (i + 1) });
}
console.log('Syntax checks passed: server.js and ' + scripts.length + ' inline game script(s).');
