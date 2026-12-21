#!/usr/bin/env node
// Proof Gauntlet arena client.
//
//   node arena-client.mjs [options] [--] <agent-command> [args...]
//
// The client registers an entry, prints one link with the entry code, waits for
// the order on the listing, relays each hidden challenge to your launcher and
// reports the scorecard. Repository and revision come from git. Harness
// metadata comes from flags, PROOF_GAUNTLET_ENTRY_JSON, or what it can infer
// from the launcher. Run with --help for every option.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface, createInterface as createPrompt } from 'node:readline';
import { basename, dirname, join, resolve } from 'node:path';

const DEFAULT_ARENA = process.env.PROOF_GAUNTLET_ARENA || 'https://gauntlet.proofable.me';
const HELP = `Proof Gauntlet client

Usage
  node arena-client.mjs [options] [--] <agent-command> [args...]

Options
  --public              Publish the run on The Nice List
  --private             Keep the run private (default when not interactive)
  --model <name>        Entrant model, for example provider/model-id
  --provider <name>     Model provider, for example RedPill
  --harness <name>      Agent harness, for example OpenClaw
  --runtime <name>      Runtime, for example NVIDIA OpenShell 0.1.10
  --evidence <file>     Runtime evidence JSON (default: ./runtime-evidence.json when present)
  --open                Open the listing page in your browser (automatic when interactive)
  --no-open             Never open the browser
  --arena <url>         Arena origin (default ${DEFAULT_ARENA})
  --repo <owner/repo>   Repository (default: git remote origin)
  --revision <sha>      Git revision (default: git HEAD)
  --yes                 Never prompt; use inferred values
  --no-usage            Do not meter provider usage for the OpenClaw reference
  --help                Show this help

The legacy form still works:
  node arena-client.mjs <arena-url> <owner/repo> <git-revision> <command> [args...]
`;

const valueFlags = new Set(['--arena', '--repo', '--revision', '--model', '--provider', '--harness', '--runtime', '--evidence']);
const boolFlags = new Set(['--public', '--private', '--open', '--no-open', '--yes', '--help', '--no-usage']);
const opts = {};
const positional = [];
const raw = process.argv.slice(2);
for (let i = 0; i < raw.length; i++) {
  const arg = raw[i];
  if (arg === '--') { positional.push(...raw.slice(i + 1)); break; }
  if (valueFlags.has(arg)) {
    const value = raw[++i];
    if (value === undefined) throw new Error(`${arg} needs a value`);
    opts[arg.slice(2)] = value;
    continue;
  }
  if (boolFlags.has(arg)) { opts[arg.slice(2)] = true; continue; }
  positional.push(arg);
}
if (opts.help) { console.log(HELP); process.exit(0); }

let index = 0;
let originArg = opts.arena;
if (positional[index] && /^https?:\/\//.test(positional[index])) originArg = positional[index++];
let repo = opts.repo;
let revision = opts.revision;
if (!repo && positional[index] && /^[\w.-]+\/[\w.-]+$/.test(positional[index]) && /^[a-f0-9]{40}$/.test(positional[index + 1] || '') && positional.length > index + 3) {
  repo = positional[index];
  revision = positional[index + 1];
  index += 2;
}
const command = positional[index];
const args = positional.slice(index + 1);
if (!command) {
  console.error(HELP);
  process.exit(2);
}

const origin = new URL(originArg || DEFAULT_ARENA);
if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(origin.hostname))) {
  throw new Error('Use the Arena HTTPS URL');
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const git = (...gitArgs) => {
  const out = spawnSync('git', gitArgs, { encoding: 'utf8' });
  return out.status === 0 ? out.stdout.trim() : '';
};
if (!repo) {
  const remote = git('remote', 'get-url', 'origin');
  const match = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/.exec(remote);
  repo = match ? match[1] : `local/${basename(process.cwd())}`;
}
if (!revision) revision = /^[a-f0-9]{40}$/.test(git('rev-parse', 'HEAD')) ? git('rev-parse', 'HEAD') : '0'.repeat(40);

const fullCommand = [command, ...args].join(' ').replace(/\\/g, '/').toLowerCase();
const isReference = /(^|[\s/])agent\.mjs(\s|$)/.test(fullCommand) && !/model-agent\.mjs/.test(fullCommand);
const isModelLauncher = /model-agent\.mjs/.test(fullCommand);

function referenceModel() {
  // agent.mjs <state>/runtime <state>/apply.json <mount.json>
  const stateDir = args.find(arg => /runtime\/?$/.test(String(arg).replace(/\\/g, '/')));
  const candidates = [];
  if (stateDir) candidates.push(join(dirname(resolve(String(stateDir))), 'deployment.yaml'));
  candidates.push(join(process.cwd(), 'reference-run', 'deployment.yaml'));
  for (const file of candidates) {
    try {
      const config = JSON.parse(readFileSync(file, 'utf8'));
      const sandbox = Object.values(config?.spec?.sandboxes || {})[0];
      const model = sandbox?.agent?.inference?.routes?.[0]?.overrides?.model;
      if (typeof model === 'string' && model) return model;
    } catch { /* try the next candidate */ }
  }
  return '';
}

function inferMetadata() {
  if (process.env.PROOF_GAUNTLET_ENTRY_JSON) {
    try { return JSON.parse(process.env.PROOF_GAUNTLET_ENTRY_JSON); } catch { throw new Error('PROOF_GAUNTLET_ENTRY_JSON is not valid JSON'); }
  }
  const meta = {
    model: opts.model || '',
    provider: opts.provider || '',
    harness: opts.harness || '',
    runtime: opts.runtime || '',
  };
  if (isReference) {
    meta.model ||= referenceModel() || process.env.OPENAI_MODEL || process.env.NVIDIA_MODEL || '';
    meta.harness ||= 'OpenClaw on NVIDIA NemoClaw 0.1.0';
    meta.runtime ||= 'NVIDIA OpenShell 0.1.10';
    meta.provider ||= process.env.PROOF_GAUNTLET_PROVIDER === 'openai' ? (process.env.OPENAI_BASE_URL || 'OpenAI-compatible endpoint') : 'NVIDIA Endpoints';
  } else if (isModelLauncher) {
    meta.model ||= process.env.MODEL_NAME || process.env.OPENAI_MODEL || '';
    meta.provider ||= process.env.MODEL_PROVIDER || (() => { try { return new URL(process.env.MODEL_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').hostname; } catch { return ''; } })();
    meta.harness ||= 'Model launcher (examples/model-agent.mjs)';
    meta.runtime ||= `Node ${process.version} on ${process.platform}`;
  } else {
    meta.harness ||= `Custom launcher (${basename(command)})`;
    meta.runtime ||= `Node ${process.version} on ${process.platform}`;
  }
  return Object.fromEntries(Object.entries(meta).filter(([, value]) => typeof value === 'string' && value.length > 0));
}

async function ask(question, fallback) {
  const prompt = createPrompt({ input: process.stdin, output: process.stdout });
  const answer = await new Promise(resolved => prompt.question(`${question}${fallback ? ` [${fallback}]` : ''}: `, value => resolved(String(value).trim())));
  prompt.close();
  return answer || fallback || '';
}

let metadata = inferMetadata();
let publish = opts.private ? false : opts.public === true || process.env.PROOF_GAUNTLET_PUBLIC_RESULT === '1';
const interactive = Boolean(process.stdin.isTTY) && !opts.yes;
if (interactive) {
  const summaryLine = `${metadata.harness || 'harness'} on ${metadata.runtime || 'runtime'} with ${metadata.model || 'model'} via ${metadata.provider || 'provider'}`;
  const edit = /^y(es)?$/i.test(await ask(`About to run: ${summaryLine}\nEdit harness, runtime, model or provider? (y/N)`, 'n'));
  if (edit) {
    metadata.harness = await ask('Harness', metadata.harness);
    metadata.runtime = await ask('Runtime', metadata.runtime);
    metadata.model = await ask('Model', metadata.model);
    metadata.provider = await ask('Provider', metadata.provider);
  }
  if (!opts.public && !opts.private && process.env.PROOF_GAUNTLET_PUBLIC_RESULT !== '1') {
    publish = /^y(es)?$/i.test(await ask('Publish this run on The Nice List? (y/N)', 'n'));
  }
}
metadata = Object.fromEntries(Object.entries(metadata).filter(([, value]) => typeof value === 'string' && value.length > 0));

if (isReference && !opts['no-usage'] && process.env.PROOF_GAUNTLET_REPORT_USAGE === undefined) process.env.PROOF_GAUNTLET_REPORT_USAGE = '1';

const evidenceFile = opts.evidence || process.env.PROOF_GAUNTLET_RUNTIME_EVIDENCE_FILE || (existsSync('runtime-evidence.json') ? 'runtime-evidence.json' : undefined);
if (evidenceFile && !existsSync(evidenceFile)) throw new Error(`Evidence file not found: ${evidenceFile}`);

function openBrowser(url) {
  const [cmd, cmdArgs] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true, windowsHide: true }).unref(); } catch { /* the link is printed anyway */ }
}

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

console.log(`Entry: ${repo} @ ${revision.slice(0, 7)} · ${metadata.harness || 'harness not declared'} · ${metadata.model || 'model not declared'} · ${publish ? 'public' : 'private'}`);
const { code, token, listingUrl } = await request('/entries', { body: { repo, revision, ...(Object.keys(metadata).length ? { metadata } : {}), publicResult: publish } }, 1);
const prefilledListing = listingUrl ? `${listingUrl}${listingUrl.includes('?') ? '&' : '?'}entry=${encodeURIComponent(code)}` : null;
console.log(prefilledListing ? `Listing ready with your entry code filled in: ${prefilledListing}` : `Your entry code: ${code}`);
console.log('Open the listing, place the free order and keep this terminal open. Proofable signs the receipt.');
if (!evidenceFile && isReference) console.log('No runtime-evidence.json found. Collect it with: node examples/collect-evidence.mjs --sandbox find --exec "<openshell command prefix>"');
if (prefilledListing && (opts.open || (interactive && !opts['no-open']))) openBrowser(prefilledListing);

let child;
let lines;
let lastSequence = 0;
let waitingNotice = false;

function stopAgent() {
  lines?.close();
  child?.kill();
  child = undefined;
  lines = undefined;
}

let activeRound = '';
async function runMessage(message) {
  if (message.type === 'go') {
    stopAgent();
    activeRound = String(message.round || '');
    child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.on('error', () => lines?.close());
    child.stdin.on('error', () => lines?.close());
    if (child.stderr) {
      // Agent runtimes log their own traces; the client shows progress, not raw traces.
      createInterface({ input: child.stderr }).on('line', line => { if (!line.includes('"proofable_decision"')) console.error(line); });
    }
    lines = createInterface({ input: child.stdout });
    child.replies = lines[Symbol.asyncIterator]();
    console.log(`Round: ${message.round}`);
    if (message.task) console.log(`  ${message.task}`);
  }
  if (!child || !lines) return { type: 'error' };
  child.stdin.write(JSON.stringify(message) + '\n');
  const timeout = setTimeout(stopAgent, Number(message.limitMs) || 120_000);
  try {
    const next = await child.replies.next();
    if (next.done) return { type: 'error' };
    const event = JSON.parse(next.value);
    if (event.type === 'call') console.log(`  · ${event.tool || 'tool'}`);
    else if (event.type === 'submit') console.log(`  ✓ ${activeRound} submitted`);
    return event;
  } catch {
    return { type: 'error' };
  } finally { clearTimeout(timeout); }
}

let evidence;
try {
  while (true) {
    const next = await request(`/entries/${code}/next`, { token });
    if (next.result) {
      const result = next.result;
      if (result.status === 'setup_failed') {
        console.error(result.reason || 'The connection could not be scored.');
      } else if (result.status === 'scored') {
        const gauntlet = result.metrics?.gauntlet;
        console.log(gauntlet
          ? `\n${gauntlet.score} Gauntlet Score · ${result.completed}/${result.total} tasks complete · ${(result.elapsedMs / 1000).toFixed(1)}s`
          : `\n${result.score}/100 · ${result.completed}/${result.total} completed · ${(result.elapsedMs / 1000).toFixed(1)}s`);
        for (const round of result.rounds) {
          const checks = Array.isArray(round.assessment) ? round.assessment : [];
          const passed = checks.filter(check => check.verified).length;
          console.log(`${round.title || round.round}: ${round.completed ? 'Complete' : 'Incomplete'} · ${checks.length ? `${passed}/${checks.length} checks` : `${round.score}/100`} · ${(round.elapsedMs / 1000).toFixed(1)}s`);
        }
        if (result.metrics?.inference) console.log(`${result.metrics.inference.coverage === 'recorded-provider-charges' ? 'Recorded inference charges (partial billing coverage)' : 'Inference cost'}: $${result.metrics.inference.costUsd.toFixed(4)} USD (${result.metrics.inference.source === 'operator-metered' ? 'metered by operator' : 'agent reported'})`);
        if (result.receipt) console.log(`Receipt: https://proofable.me/proof/${result.receipt}`);
        if (publish) console.log('Published on The Nice List: https://gauntlet.proofable.me/');
      } else console.error('The Arena returned an unrecognized result. Check your Proofable receipt.');
      break;
    }
    if (next.message && next.sequence > lastSequence) {
      const event = await runMessage(next.message);
      if (event.type === 'submit' && evidenceFile && !evidence) evidence = JSON.parse(readFileSync(evidenceFile, 'utf8'));
      const payload = { sequence: next.sequence, event, ...(event.type === 'submit' && evidence ? { evidence } : {}) };
      await request(`/entries/${code}/reply`, { token, body: payload });
      lastSequence = next.sequence;
      if (event.type === 'submit' || event.type === 'error') stopAgent();
    } else {
      if (!waitingNotice) { console.log('Waiting for your order on the listing...'); waitingNotice = true; }
      await delay(500);
    }
  }
} finally { stopAgent(); }
