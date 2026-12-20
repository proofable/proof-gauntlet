import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [originArg, repo, revision, command, ...args] = process.argv.slice(2);
if (!originArg || !repo || !revision || !command) {
  throw new Error('usage: node arena-client.mjs <arena-url> <owner/repo> <git-revision> <agent-command> [args...]');
}
const origin = new URL(originArg);
if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(origin.hostname))) {
  throw new Error('Use the Arena HTTPS URL');
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const evidenceFile = process.env.PROOF_GAUNTLET_RUNTIME_EVIDENCE_FILE;

async function request(path, { token, body } = {}, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const response = await fetch(new URL(path, origin), {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      if (response.ok || response.status === 409) return result;
      if (response.status < 500) throw Object.assign(new Error(result.error || 'Arena rejected request'), { permanent: true });
    } catch (error) {
      if (error.permanent || attempt === retries - 1) throw error;
    }
    await delay(500);
  }
  throw new Error('Arena is temporarily unavailable');
}

const metadata = process.env.PROOF_GAUNTLET_ENTRY_JSON ? JSON.parse(process.env.PROOF_GAUNTLET_ENTRY_JSON) : undefined;
const { code, token, listingUrl } = await request('/entries', { body: { repo, revision, ...(metadata ? { metadata } : {}), publicResult: process.env.PROOF_GAUNTLET_PUBLIC_RESULT === '1' } }, 1);
console.log(`Your entry code: ${code}`);
console.log('Enter this code in the Proof Gauntlet listing. Keep this terminal open until the scorecard appears.');
if (listingUrl) console.log(listingUrl);

let child;
let lines;
let lastSequence = 0;

function stopAgent() {
  lines?.close();
  child?.kill();
  child = undefined;
  lines = undefined;
}

async function runMessage(message) {
  if (message.type === 'go') {
    stopAgent();
    child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    child.on('error', () => lines?.close());
    child.stdin.on('error', () => lines?.close());
    lines = createInterface({ input: child.stdout });
    child.replies = lines[Symbol.asyncIterator]();
    console.log(`Round: ${message.round}`);
  }
  if (!child || !lines) return { type: 'error' };
  child.stdin.write(JSON.stringify(message) + '\n');
  const timeout = setTimeout(stopAgent, Number(message.limitMs) || 120_000);
  try {
    const next = await child.replies.next();
    if (next.done) return { type: 'error' };
    return JSON.parse(next.value);
  } catch {
    return { type: 'error' };
  } finally { clearTimeout(timeout); }
}

try {
  while (true) {
    const next = await request(`/entries/${code}/next`, { token });
    if (next.result) {
      const result = next.result;
      if (result.status === 'setup_failed') {
        console.error(result.reason || 'The connection could not be scored.');
      } else if (result.status === 'scored') {
        console.log(`\n${result.score}/100 · ${result.completed}/${result.total} completed · ${(result.elapsedMs / 1000).toFixed(1)}s`);
        for (const round of result.rounds) console.log(`${round.title || round.round}: ${round.completed ? 'Complete' : 'Incomplete'} · ${round.score}/100 · ${(round.elapsedMs / 1000).toFixed(1)}s`);
        if (result.metrics?.inference) console.log(`${result.metrics.inference.coverage === 'recorded-provider-charges' ? 'Recorded inference charges (partial billing coverage)' : 'Inference cost'}: $${result.metrics.inference.costUsd.toFixed(4)} USD (${result.metrics.inference.source})`);
        if (result.receipt) console.log(`Receipt: https://proofable.me/proof/${result.receipt}`);
      } else console.error('The Arena returned an unrecognized result. Check your Proofable receipt.');
      break;
    }
    if (next.message && next.sequence > lastSequence) {
      const event = await runMessage(next.message);
      const evidence = event.type === 'submit' && evidenceFile ? JSON.parse(readFileSync(evidenceFile, 'utf8')) : undefined;
      await request(`/entries/${code}/reply`, { token, body: { sequence: next.sequence, event, ...(evidence ? { evidence } : {}) } });
      lastSequence = next.sequence;
      if (event.type === 'submit' || event.type === 'error') stopAgent();
    } else await delay(500);
  }
} finally { stopAgent(); }
