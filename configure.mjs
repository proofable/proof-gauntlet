import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

// Official NemoClaw v0.1.0 managed-Docker deployment, matching release image.
// NVIDIA Endpoints is the default. A generic OpenAI-compatible endpoint is
// supported when OpenAI-compatible environment variables are supplied.
const PROVIDERS = {
  nvidia: {
    name: 'nvidia-prod',
    endpoint: 'https://integrate.api.nvidia.com/v1',
    credentialEnv: 'NVIDIA_API_KEY',
    defaultModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  },
  openai: {
    name: 'openai-compatible',
    endpoint: '',
    credentialEnv: 'OPENAI_API_KEY',
    defaultModel: 'openai/default',
  },
};
const [destination = 'deployment.yaml', modelArg = '', providerArg = 'nvidia'] = process.argv.slice(2);
const providerKey = String(providerArg || 'nvidia').trim().toLowerCase();
const provider = PROVIDERS[providerKey];
if (!provider) throw new Error('Expected provider nvidia or openai');
const endpoint = provider.endpoint || String(process.env.OPENAI_BASE_URL || '').trim();
if (!/^https?:\/\//.test(endpoint)) throw new Error('OPENAI_BASE_URL is required for the openai provider');
const model = modelArg || provider.defaultModel;
if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(model)) {
  throw new Error('Expected a provider model ID');
}
const image = 'ghcr.io/nvidia/nemoclaw/v1/openclaw@sha256:9f73041b4646a2c41c9a7dc59d1b4b506da0e40d592527e7b4b33c73eb45574c';
const config = {
  apiVersion: 'nemoclaw.nvidia.com/v1alpha1',
  kind: 'NemoClawConfig',
  metadata: { name: 'proof-gauntlet-openclaw', uid: randomUUID() },
  spec: {
    gateway: { management: 'managed', target: { docker: { engine: 'unix:///var/run/docker.sock' } } },
    inferenceProviders: {
      [provider.name]: {
        provider: 'openai',
        api: 'openai-completions',
        endpoint,
        credential: { env: provider.credentialEnv },
      },
    },
    // Fabric deliberately retains a native conversation across invocations.
    // Give each scored round its own OpenClaw runtime and OpenShell boundary.
    sandboxes: Object.fromEntries(['find', 'solve', 'act', 'verify'].map(round => [round, {
        image: { ref: image },
        harness: { kind: 'nvidia.fabric.openclaw' },
        agent: { name: `${round}-agent`, inference: { routes: [{ name: 'primary', providerRef: provider.name, overrides: { model } }] } },
        network: { tier: 'isolated' },
      }])),
  },
};
// JSON is valid YAML and avoids unescaped interpolated scalar values.
writeFileSync(destination, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log('Generated ' + destination);
