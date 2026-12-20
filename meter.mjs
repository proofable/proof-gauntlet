import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Fresh NemoClaw/OpenClaw reference only. Read the billing
// metadata from OpenClaw's pinned native transcript store. No prompt, response
// body, credential, or transcript leaves the container. An incomplete trace
// cannot be treated as a complete bill.
const readBilling = String.raw`
import json, pathlib, sqlite3, sys
round_name, runtime_id = sys.argv[1:]
root = pathlib.Path('/sandbox/artifacts/.fabric')
agent = root / 'state/nvidia.fabric.openclaw' / (round_name + '-agent')
db = agent / 'agents/default/agent/openclaw-agent.sqlite'
connection = sqlite3.connect('file:' + str(db) + '?mode=ro', uri=True)
rows = connection.execute("SELECT event_json FROM transcript_events WHERE message_role='assistant' ORDER BY seq").fetchall()
results = list((root / runtime_id).glob('invocation-*/run-result.json'))
requests = list((root / runtime_id).glob('invocation-*/adapter-invocation.json'))
if not rows or not results or len(results) != len(requests):
    raise ValueError('Incomplete run evidence')
total = dict(costUsd=0, inputTokens=0, outputTokens=0, unattributedCalls=0)
seen = set()
for (raw,) in rows:
    message = json.loads(raw)['message']
    usage = message.get('usage', {})
    response_id = message.get('responseId')
    # OpenClaw may append its zero-usage delivery mirror after the invocation
    # returns. It is a transcript event, not a second model response.
    if (message.get('api') == 'openclaw-transcript' and message.get('provider') == 'openclaw'
            and message.get('model') == 'delivery-mirror' and 'openclawDeliveryMirror' in message
            and not response_id and usage.get('totalTokens') == 0 and usage.get('cost', {}).get('total') == 0):
        continue
    # DNS resolution failure occurs before a provider response or bill.
    if (message.get('stopReason') == 'error' and message.get('errorCode') == 'ENOTFOUND'
            and not response_id and usage.get('usageReport', {}).get('state') == 'unavailable'):
        continue
    if message.get('stopReason') == 'error' and not response_id and usage.get('usageReport', {}).get('state') == 'unavailable':
        total['unattributedCalls'] += 1
        continue
    cost = usage.get('cost', {})
    if (usage.get('usageReport', {}).get('state') != 'available' or cost.get('totalOrigin') != 'provider-billed'
            or not response_id or response_id in seen):
        raise ValueError('Unattributed or incomplete provider usage')
    seen.add(response_id)
    prompt = usage.get('contextUsage', {}).get('promptTokens')
    output = usage.get('output')
    billed = cost.get('total')
    if not isinstance(prompt, int) or not isinstance(output, int) or not isinstance(billed, (int, float)) or min(prompt, output, billed) < 0:
        raise ValueError('Invalid billing metrics')
    total['inputTokens'] += prompt
    total['outputTokens'] += output
    total['costUsd'] += billed
if len(seen) < len(results):
    raise ValueError('Missing billed model responses')
print(json.dumps(total))
`;

function meterRounds(applyFile, names, exec) {
  const applied = JSON.parse(readFileSync(applyFile, 'utf8'));
  const workspace = applied.connection?.workspace;
  if (applied.outcome !== 'succeeded' || !/^nc-[a-f0-9]+$/.test(workspace || '')) return undefined;
  try {
    const run = args => exec('docker', args, { encoding: 'utf8', timeout: 20_000, maxBuffer: 64_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const containers = run(['ps', '--format', '{{.Names}}']).trim().split(/\r?\n/);
    const total = { currency: 'USD', scope: 'model-inference', costUsd: 0, inputTokens: 0, outputTokens: 0, unattributedCalls: 0 };
    const rounds = {};
    for (const round of names) {
      const runtime = applied.agents?.[round]?.runtimeId;
      const matches = containers.filter(name => name.startsWith(`openshell-${workspace}--${round}-`) && !name.endsWith('-supervisor'));
      if (!/^runtime-[\d-]+$/.test(runtime || '') || matches.length !== 1) return undefined;
      const metrics = JSON.parse(run(['exec', matches[0], 'python', '-c', readBilling, round, runtime]));
      for (const key of ['costUsd', 'inputTokens', 'outputTokens', 'unattributedCalls']) {
        if (!Number.isFinite(metrics[key]) || metrics[key] < 0) return undefined;
        total[key] += metrics[key];
      }
      rounds[round[0].toUpperCase() + round.slice(1)] = { ...metrics, currency: 'USD', scope: 'model-inference', coverage: metrics.unattributedCalls ? 'recorded-provider-charges' : 'complete' };
    }
    return { ...total, coverage: total.unattributedCalls ? 'recorded-provider-charges' : 'complete', rounds };
  } catch {
    return undefined;
  }
}

export function meterReference(applyFile, exec = execFileSync) {
  return meterRounds(applyFile, ['find', 'solve', 'act', 'verify'], exec);
}

export function meterReferenceRound(applyFile, round, exec = execFileSync) {
  if (!['find', 'solve', 'act', 'verify'].includes(round)) return undefined;
  return meterRounds(applyFile, [round], exec)?.rounds[round[0].toUpperCase() + round.slice(1)];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const usage = meterReference(process.argv[2]);
  if (!usage) process.exitCode = 1;
  else console.log(JSON.stringify(usage));
}
