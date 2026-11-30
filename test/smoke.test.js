'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const root = path.resolve(__dirname, '..');

async function startServer(dataFile) {
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      GUNGAME_DATA_FILE: dataFile,
      ALLOWED_ORIGINS: 'http://127.0.0.1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  let settled = false;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error('Server did not start. Output: ' + output));
    }, 10000);
    const onData = (chunk) => {
      output += chunk.toString();
      const match = output.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, port: Number(match[1]), output: () => output });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('Server exited before becoming ready (' + code + '). Output: ' + output));
    });
  });
}

async function stopServer(instance) {
  if (!instance || instance.child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      instance.child.kill('SIGKILL');
      resolve();
    }, 2500);
    timer.unref();
    instance.child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    instance.child.kill('SIGTERM');
  });
}

function waitForSocketMessage(socket, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('message', onMessage);
      reject(new Error('Timed out waiting for expected WebSocket message.'));
    }, timeoutMs);
    const onMessage = (data) => {
      let value;
      try { value = JSON.parse(data.toString()); } catch { return; }
      if (!predicate(value)) return;
      clearTimeout(timer);
      socket.off('message', onMessage);
      resolve(value);
    };
    socket.on('message', onMessage);
  });
}

test('server health, account auth, WebSocket auth, and account persistence', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gungame-release-test-'));
  const dataFile = path.join(tempDir, 'accounts.json');
  let instance = await startServer(dataFile);
  t.after(async () => {
    await stopServer(instance);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  let response = await fetch('http://127.0.0.1:' + instance.port + '/healthz');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });

  response = await fetch('http://127.0.0.1:' + instance.port + '/api/config', {
    headers: { Origin: 'http://127.0.0.1' }
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), 'http://127.0.0.1');

  response = await fetch('http://127.0.0.1:' + instance.port + '/api/config', {
    headers: { Origin: 'https://not-allowed.invalid' }
  });
  assert.equal(response.status, 403);

  response = await fetch('http://127.0.0.1:' + instance.port + '/api/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'release_tester', password: 'StrongTestPassword123!' })
  });
  assert.equal(response.status, 201);
  const created = await response.json();
  assert.match(created.token, /^[\w-]{30,100}$/);
  assert.match(created.recoveryCode, /^[A-F0-9]{16}$/);

  response = await fetch('http://127.0.0.1:' + instance.port + '/api/me', {
    headers: { Authorization: 'Bearer ' + created.token }
  });
  assert.equal(response.status, 200, 'Bearer token must work on authenticated API routes');
  let me = await response.json();
  assert.equal(me.user.username, 'release_tester');

  response = await fetch('http://127.0.0.1:' + instance.port + '/api/profile', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      Authorization: 'Bearer ' + created.token
    },
    body: JSON.stringify({ profile: { ...me.user.profile, handle: 'Release QA' } })
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).user.profile.handle, 'Release QA');

  response = await fetch('http://127.0.0.1:' + instance.port + '/api/signin', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'release_tester', password: 'StrongTestPassword123!' })
  });
  assert.equal(response.status, 200);
  const secondSession = await response.json();
  response = await fetch('http://127.0.0.1:' + instance.port + '/api/signout', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + secondSession.token }
  });
  assert.equal(response.status, 200);
  response = await fetch('http://127.0.0.1:' + instance.port + '/api/me', {
    headers: { Authorization: 'Bearer ' + secondSession.token }
  });
  assert.equal(response.status, 401, 'signout must revoke the selected session');

  const socket = new WebSocket('ws://127.0.0.1:' + instance.port + '/chat?room=release_test', {
    origin: 'http://127.0.0.1'
  });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  const welcome = waitForSocketMessage(socket, (message) => message.type === 'welcome');
  socket.send(JSON.stringify({ type: 'join', name: 'Release Tester', token: created.token }));
  assert.ok((await welcome).playerId);

  socket.send(JSON.stringify({ type: 'ranked-queue-join' }));
  response = await fetch('http://127.0.0.1:' + instance.port + '/api/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'release_opponent', password: 'StrongTestPassword456!' })
  });
  assert.equal(response.status, 201);
  const opponentAccount = await response.json();
  const opponentSocket = new WebSocket('ws://127.0.0.1:' + instance.port + '/chat?room=release_test_2', {
    origin: 'http://127.0.0.1'
  });
  await new Promise((resolve, reject) => {
    opponentSocket.once('open', resolve);
    opponentSocket.once('error', reject);
  });
  const opponentWelcome = waitForSocketMessage(opponentSocket, (message) => message.type === 'welcome');
  opponentSocket.send(JSON.stringify({ type: 'join', name: 'Release Opponent', token: opponentAccount.token }));
  assert.ok((await opponentWelcome).playerId);

  const firstMatchFound = waitForSocketMessage(socket, (message) => message.type === 'ranked-match-found');
  const secondMatchFound = waitForSocketMessage(opponentSocket, (message) => message.type === 'ranked-match-found');
  opponentSocket.send(JSON.stringify({ type: 'ranked-queue-join' }));
  await Promise.all([firstMatchFound, secondMatchFound]);

  const opponentRankUpdate = waitForSocketMessage(opponentSocket, (message) => message.type === 'ranked-update');
  const opponentMatchResult = waitForSocketMessage(opponentSocket, (message) => message.type === 'ranked-match-result');
  await new Promise((resolve) => {
    socket.once('close', resolve);
    socket.close();
  });
  const forfeitUpdate = await opponentRankUpdate;
  await opponentMatchResult;
  assert.equal(forfeitUpdate.ranked.rating, 1050, 'the remaining player receives the ranked forfeit win');
  assert.equal(forfeitUpdate.ranked.matches, 1);
  assert.equal(forfeitUpdate.ranked.wins, 1);

  await new Promise((resolve) => {
    opponentSocket.once('close', resolve);
    opponentSocket.close();
  });

  await stopServer(instance);
  instance = await startServer(dataFile);
  response = await fetch('http://127.0.0.1:' + instance.port + '/api/me', {
    headers: { Authorization: 'Bearer ' + created.token }
  });
  assert.equal(response.status, 200, 'account session must survive a server restart');
  me = await response.json();
  assert.equal(me.user.profile.handle, 'Release QA');
});
