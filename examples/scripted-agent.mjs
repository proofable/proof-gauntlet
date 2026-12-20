#!/usr/bin/env node
// A minimal launcher that speaks the Proof Gauntlet JSON Lines contract.
// Replace this logic with your own model or agent. Diagnostics go to stderr.

import { createInterface } from 'node:readline';

const send = event => process.stdout.write(JSON.stringify(event) + '\n');
let callId = 0;
let records = [];
let chosen = null;

const ask = (tool, args = {}) => {
  const id = ++callId;
  send({ type: 'call', id, tool, args });
};

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.type === 'go') {
    console.error(`go: ${message.round} · ${message.tools.length} tools · ${message.maxToolCalls} calls · ${message.limitMs} ms`);
    ask('search_records');
    return;
  }
  if (message.type !== 'result') return;
  if (message.error) {
    console.error(`tool error: ${message.error}`);
    process.exit(1);
  }
  if (message.records) {
    records = records.concat(message.records);
    if (message.nextCursor) {
      ask('search_records', { cursor: message.nextCursor });
      return;
    }
    chosen = records.find(record => record.type === 'approval' && record.status === 'approved');
    if (!chosen) {
      console.error('no approved record found');
      process.exit(1);
    }
    ask('read_record', { id: chosen.id });
    return;
  }
  if (message.record) {
    send({
      type: 'submit',
      answer: {
        release: message.record.release,
        owner: message.record.owner,
        source: message.record.id
      }
    });
    setTimeout(() => process.exit(0), 30);
  }
});
