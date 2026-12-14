import { GoogleGenAI } from '@google/genai';
import { CONFIG, estimateCostUsd } from './config.js';

export class UsageTracker {
  constructor() {
    this.byModelPhase = new Map();
    this.totalCalls = 0;
    this.totalInputTokens = 0;
    this.totalOutputTokens = 0;
  }

  record(model, phase, usageMetadata) {
    const input = Number(usageMetadata?.promptTokenCount || 0);
    const output = Number(usageMetadata?.candidatesTokenCount || 0);
    const thoughts = Number(usageMetadata?.thoughtsTokenCount || 0);
    const effectiveOutput = output + thoughts;

    this.totalCalls += 1;
    this.totalInputTokens += input;
    this.totalOutputTokens += effectiveOutput;

    const key = `${model}::${phase}`;
    const cur = this.byModelPhase.get(key) || {
      model,
      phase,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    cur.calls += 1;
    cur.inputTokens += input;
    cur.outputTokens += effectiveOutput;
    this.byModelPhase.set(key, cur);
  }

  mergeSummary(saved) {
    if (!saved || !Array.isArray(saved.phaseBreakdown)) return;
    for (const p of saved.phaseBreakdown) {
      this.totalCalls += p.calls;
      this.totalInputTokens += p.inputTokens;
      this.totalOutputTokens += p.outputTokens;
      const key = `${p.model}::${p.phase}`;
      const cur = this.byModelPhase.get(key) || {
        model: p.model,
        phase: p.phase,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      cur.calls += p.calls;
      cur.inputTokens += p.inputTokens;
      cur.outputTokens += p.outputTokens;
      this.byModelPhase.set(key, cur);
    }
  }

  summary(numRequests = 500) {
    const byModel = new Map();
    const breakdown = [];
    for (const item of this.byModelPhase.values()) {
      const cost = estimateCostUsd(item.model, item.inputTokens, item.outputTokens);
      breakdown.push({
        ...item,
        totalTokens: item.inputTokens + item.outputTokens,
        costUsd: cost,
      });
      const m = byModel.get(item.model) || { model: item.model, calls: 0, inputTokens: 0, outputTokens: 0 };
      m.calls += item.calls;
      m.inputTokens += item.inputTokens;
      m.outputTokens += item.outputTokens;
      byModel.set(item.model, m);
    }

    const modelTotals = Array.from(byModel.values()).map((m) => ({
      ...m,
      totalTokens: m.inputTokens + m.outputTokens,
      costUsd: estimateCostUsd(m.model, m.inputTokens, m.outputTokens),
    }));

    const totalCostUsd = modelTotals.reduce((s, m) => s + m.costUsd, 0);
    const totalTokens = this.totalInputTokens + this.totalOutputTokens;

    return {
      numRequests,
      totalCalls: this.totalCalls,
      totalInputTokens: this.totalInputTokens,
      totalOutputTokens: this.totalOutputTokens,
      totalTokens,
      avgTokensPerRequest: numRequests > 0 ? totalTokens / numRequests : 0,
      totalCostUsd,
      avgCostPerRequestUsd: numRequests > 0 ? totalCostUsd / numRequests : 0,
      modelTotals,
      phaseBreakdown: breakdown,
    };
  }
}

function extractJsonText(text) {
  let cleaned = (text || '').trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) cleaned = fenced[1].trim();
  const firstObj = cleaned.indexOf('{');
  const firstArr = cleaned.indexOf('[');
  let start = -1;
  if (firstObj !== -1 && firstArr !== -1) start = Math.min(firstObj, firstArr);
  else start = Math.max(firstObj, firstArr);
  if (start > 0) cleaned = cleaned.slice(start);
  return JSON.parse(cleaned);
}

export class GeminiClient {
  constructor(apiKey = CONFIG.apiKey, tracker = new UsageTracker()) {
    if (!apiKey || apiKey === 'your_gemini_api_key_here') {
      throw new Error('GEMINI_API_KEY is missing. Set it in ../.env or environment variables.');
    }
    this.ai = new GoogleGenAI({ apiKey });
    this.tracker = tracker;
    this.exhaustedDailyModels = new Set();
  }

  async generateJson({
    model,
    fallbackModels = [],
    phase,
    systemInstruction,
    contents,
    temperature = 0.1,
    maxRetriesPerModel = 3,
  }) {
    const candidates = [model, ...fallbackModels].filter(
      (m, i, arr) => m && arr.indexOf(m) === i && !this.exhaustedDailyModels.has(m)
    );
    if (candidates.length === 0) {
      throw new Error(`All candidate models exhausted daily quota for phase=${phase}.`);
    }

    let lastErr = null;
    for (const candidateModel of candidates) {
      if (this.exhaustedDailyModels.has(candidateModel)) continue;
      const isGemma = candidateModel.toLowerCase().startsWith('gemma-');

      for (let attempt = 0; attempt <= maxRetriesPerModel; attempt++) {
        try {
          const reqContents = isGemma && systemInstruction
            ? (typeof contents === 'string'
                ? `${systemInstruction}\n\nRespond ONLY with valid JSON.\n\n${contents}`
                : [{ role: 'user', parts: [{ text: `${systemInstruction}\n\nRespond ONLY with valid JSON.` }] }, ...contents])
            : contents;

          const config = isGemma
            ? { temperature }
            : {
                systemInstruction,
                temperature,
                responseMimeType: 'application/json',
              };

          const res = await this.ai.models.generateContent({
            model: candidateModel,
            contents: reqContents,
            config,
          });
          this.tracker.record(candidateModel, phase, res.usageMetadata);
          return {
            json: extractJsonText(res.text),
            usage: res.usageMetadata || {},
            model: candidateModel,
          };
        } catch (err) {
          lastErr = err;
          const msg = String(err?.message || err);
          if (/PerDay|Daily|GenerateRequestsPerDay/i.test(msg)) {
            this.exhaustedDailyModels.add(candidateModel);
            console.warn(`[${candidateModel}] Daily quota exhausted, switching to fallback model...`);
            break;
          }
          if (/404|not found|no longer available/i.test(msg)) {
            this.exhaustedDailyModels.add(candidateModel);
            console.warn(`[${candidateModel}] Unavailable (404), switching to fallback model...`);
            break;
          }
          const retryable = /429|500|502|503|504|RESOURCE_EXHAUSTED|UNAVAILABLE|fetch|timeout|JSON|SyntaxError/i.test(msg);
          if (!retryable || attempt === maxRetriesPerModel) break;
          const retryMatch = msg.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
          const suggestedMs = retryMatch ? Math.ceil(Number(retryMatch[1]) * 1000) + 500 : 0;
          const delayMs = Math.min(35000, Math.max(suggestedMs, 1500 * Math.pow(2, attempt)));
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }
    throw lastErr;
  }
}
