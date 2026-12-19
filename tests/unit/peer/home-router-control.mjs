import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { readHomeRouter } from '../../../peer/runtime/network-settings.js';
import { controlHandler } from '../../../src/roles/control.js';

const tokenFile = process.env.DEX_CONTROL_TOKEN_FILE;
const token = readFileSync(tokenFile, 'utf8');
const dataDir = dirname(tokenFile);
const active = readHomeRouter(dataDir) === true;
const handle = controlHandler({ token, role: { status: () => ({}) }, dataDir, activeHomeRouter: () => active });

// Run actual control routes and MCP stdio without opening a TCP socket.
globalThis.fetch = (input, { method, headers, body }) => {
  const url = new URL(input);
  assert.equal(url.origin, 'http://127.0.0.1:12345');
  const req = Object.assign(new EventEmitter(), { method, headers, url: url.pathname });
  return new Promise(resolve => {
    let status;
    handle(req, {
      writeHead(code) { status = code; },
      end(data) { resolve(new Response(data, { status })); },
    });
    if (body !== undefined) req.emit('data', body);
    req.emit('end');
  });
};
