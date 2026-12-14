import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const CODE_DIR = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(CODE_DIR, '..');
export const DATASET_DIR = path.join(REPO_ROOT, 'dataset');
export const CACHE_DIR = path.join(CODE_DIR, 'cache');
export const TRACES_DIR = path.join(CODE_DIR, 'traces');
export const EVAL_DIR = path.join(CODE_DIR, 'evaluation');

export function loadEnv() {
  const candidates = [
    path.join(REPO_ROOT, '.env'),
    path.join(REPO_ROOT, '.env.local'),
    path.join(CODE_DIR, '.env'),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

loadEnv();

export const CONFIG = {
  apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
  reasoningModel: process.env.GEMINI_REASONING_MODEL || 'gemini-3.5-flash-lite',
  reasoningFallbackModels: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemma-4-26b-a4b-it', 'gemma-4-31b-it'],
  mediaModel: process.env.GEMINI_MEDIA_MODEL || 'gemini-3.5-flash-lite',
  mediaFallbackModels: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'],
  evalModel: process.env.GEMINI_EVAL_MODEL || 'gemini-3.1-flash-lite',
  evalFallbackModels: ['gemma-4-26b-a4b-it', 'gemini-3.5-flash-lite', 'gemma-4-31b-it'],
  concurrency: Number(process.env.AGENT_CONCURRENCY || 3),
  batchSize: Number(process.env.AGENT_BATCH_SIZE || 5),
};

export const MODEL_PRICING_USD_PER_1M = {
  'gemini-4-argon': { input: 2.50, output: 15.00 },
  'gemini-4-carbon': { input: 2.50, output: 15.00 },
  'gemini-3.8-flash': { input: 0.30, output: 2.50 },
  'gemini-3.5-flash-lite': { input: 0.10, output: 0.40 },
  'gemini-3.1-flash-lite': { input: 0.075, output: 0.30 },
  'gemma-4-31b-it': { input: 0.05, output: 0.20 },
  'gemma-4-26b-a4b-it': { input: 0.04, output: 0.16 },
};

export function estimateCostUsd(model, inputTokens, outputTokens) {
  const pricing = MODEL_PRICING_USD_PER_1M[model] || { input: 0.10, output: 0.40 };
  return (inputTokens / 1e6) * pricing.input + (outputTokens / 1e6) * pricing.output;
}
