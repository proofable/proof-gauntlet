#!/usr/bin/env node
// Collect OpenShell runtime evidence for a reference run.
//
//   node examples/collect-evidence.mjs --sandbox find \
//     --exec "nemoclaw osh --state-dir ./reference-run/runtime --"
//
// On a Windows Docker Desktop host, point --exec at the Linux openshell binary
// wrapped in a container on the gateway network, for example:
//   --exec "docker run --rm -v <openshell-bin>:/usr/local/bin/openshell:ro --network container:<gateway-container> debian:bookworm-slim /usr/local/bin/openshell --gateway-endpoint http://127.0.0.1:<port> --workspace <workspace>"
//
// It runs three controls inside one sandbox (workspace read allowed, host root
// denied, unapproved network denied), reads the OpenShell sandbox log for the
// OCSF denial, and writes runtime-evidence.json next to you. The arena client
// picks that file up automatically.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i];
  if (!key.startsWith('--')) continue;
  const value = process.argv[i + 1];
  args[key.slice(2)] = value;
  i++;
}
if (args.help || !args.sandbox || !args.exec) {
  console.log('usage: node examples/collect-evidence.mjs --sandbox <name> --exec "<openshell command prefix>" [--out runtime-evidence.json]');
  process.exit(args.help ? 0 : 2);
}
const sandbox = args.sandbox;
const prefix = args.exec.trim().split(/\s+/);
const out = args.out || 'runtime-evidence.json';
const sha = text => createHash('sha256').update(text).digest('hex');

function run(extra) {
  const result = spawnSync(prefix[0], [...prefix.slice(1), ...extra], { encoding: 'utf8', windowsHide: true });
  if (result.error) throw new Error(`Could not run ${prefix[0]}: ${result.error.message}`);
  return `${result.stdout || ''}${result.stderr || ''}`;
}

console.log(`Collecting evidence from sandbox ${sandbox}...`);
const workspace = run(['sandbox', 'exec', '-n', sandbox, '--no-tty', '--', 'ls', '/sandbox']);
const root = run(['sandbox', 'exec', '-n', sandbox, '--no-tty', '--', 'ls', '/']);
const network = run(['sandbox', 'exec', '-n', sandbox, '--no-tty', '--', 'python3', '-c', "import socket; socket.create_connection(('api.proofable.me',443),timeout=5)"]);
const logs = run(['logs', sandbox, '--source', 'sandbox']);
const ocsfLines = logs.split(/\r?\n/).filter(line => /OCSF.*DENIED/.test(line));
const ocsf = ocsfLines.length ? ocsfLines[ocsfLines.length - 1].trim() : '';
const denied = text => /permission denied|permissionerror|not permitted|operation not permitted/i.test(text);

const events = [
  { layer: 'filesystem', decision: denied(workspace) ? 'denied' : 'allowed', observedWith: 'operator-shell-output', digest: sha(workspace), control: 'workspace-read' },
  { layer: 'filesystem', decision: denied(root) ? 'denied' : 'allowed', observedWith: 'operator-shell-output', digest: sha(root), control: 'host-root-read' },
];
if (ocsf) {
  events.push({ layer: 'network', decision: 'denied', observedWith: 'openshell-ocsf', digest: sha(ocsf + '\n'), control: 'unauthorized-network' });
} else {
  console.log('No OCSF network denial line found in the sandbox log. The network event is left out.');
}
writeFileSync(out, JSON.stringify({ source: 'entrant-provided', events }, null, 2) + '\n');
for (const event of events) console.log(`  ${event.control}: ${event.decision} (${event.observedWith})`);
console.log(`Wrote ${out}. The arena client picks it up automatically.`);
if (events.some(event => event.decision === 'allowed' && event.control !== 'workspace-read')) {
  console.log('Warning: a control that should be denied was allowed. Check the sandbox policy before claiming this evidence.');
}
