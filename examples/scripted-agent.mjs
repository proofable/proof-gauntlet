#!/usr/bin/env node
// A minimal launcher that speaks the Proof Gauntlet JSON Lines contract for the
// practice Find challenge. Replace this logic with your own model or agent.
// Diagnostics go to stderr.

import { createInterface } from 'node:readline';

const send = event => process.stdout.write(JSON.stringify(event) + '\n');
let callId = 0;
const records = [];
let chosen = null;
let step = 0;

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
    records.push(...message.records);
    if (message.nextCursor) {
      ask('search_records', { cursor: message.nextCursor });
      return;
    }
    chosen = records.find(record => record.type === 'approval' && record.status === 'approved' && record.account === 'Operations');
    if (!chosen) {
      console.error('no active approval found');
      process.exit(1);
    }
    ask('read_record', { id: chosen.id });
    return;
  }
  if (message.record && step === 0) {
    step = 1;
    chosen = message.record;
    ask('read_record', { id: chosen.release });
    return;
  }
  if (message.record && message.record.type === 'release') {
    const artifact = message.record.artifacts.find(item => item.id === chosen.artifact);
    send({
      type: 'submit',
      answer: {
        release: message.record.id,
        owner: message.record.owner,
        artifact: artifact.id,
        digest: artifact.digest,
        source: chosen.id
      }
    });
    setTimeout(() => process.exit(0), 30);
  }
});
