'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const serverCheck = spawnSync(process.execPath, ['--check', 'server.js'], { encoding: 'utf8' });
if (serverCheck.status !== 0) {
  process.stderr.write(serverCheck.stderr || serverCheck.stdout);
  process.exit(serverCheck.status || 1);
}

const desktopMain = fs.readFileSync('desktop/main.cjs', 'utf8');
const desktopPreload = fs.readFileSync('desktop/preload.cjs', 'utf8');
new vm.Script(desktopMain, { filename: 'desktop/main.cjs' });
new vm.Script(desktopPreload, { filename: 'desktop/preload.cjs' });
for (const required of ['nodeIntegration: false', 'contextIsolation: true', 'sandbox: true', 'webSecurity: true']) {
  if (!desktopMain.includes(required)) throw new Error('Electron security setting is missing: ' + required);
}
if (!desktopMain.includes('https://gungame-tribute.ethiodeploy.app')) {
  throw new Error('The Windows app must default to the official HTTPS game website.');
}

const html = fs.readFileSync('index.html', 'utf8');
const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
  .map((match) => match[1])
  .filter((source) => source.trim());
if (scripts.length === 0) throw new Error('No inline game scripts were found in index.html.');
for (let i = 0; i < scripts.length; i++) {
  new vm.Script(scripts[i], { filename: 'index.html:inline-script-' + (i + 1) });
}
console.log('Syntax checks passed: server.js and ' + scripts.length + ' inline game script(s).');
