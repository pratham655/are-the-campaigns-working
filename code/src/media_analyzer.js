import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, CACHE_DIR, DATASET_DIR } from './config.js';

const CACHE_FILE = path.join(CACHE_DIR, 'creative_cache.json');
const MEDIA_PATH_CACHE_FILE = path.join(CACHE_DIR, 'media_path_cache.json');

const MEDIA_SYSTEM_PROMPT = `You are a multimodal creative analyst auditing marketing ad assets (images, multi-image carousels, and videos) for a performance marketing agency.
Extract ONLY what is directly observable in the provided media. Be exact and literal.
Return a JSON object with this exact shape:
{
  "media_type": "image" | "carousel" | "video" | "text_only",
  "visible_text_and_overlays": [
    { "text": "exact text seen", "location_or_timestamp": "e.g. top 20%, bottom 19% (top 81%), or 00:00-00:03", "notes": "context" }
  ],
  "visual_scenes": [
    { "timestamp_or_card": "e.g. card_1, full_image, or 00:00-00:03", "description": "exact subjects, products, counts (e.g. 1 cup vs 2 cups), UI screens, framing, and setting" }
  ],
  "product_and_sku_details": "exact product model/flavor/trim shown, or any mismatch/address/city visible",
  "works_without_sound": true | false | null,
  "soundless_opening_summary": "what is visible in the first 00:00-00:04 without audio",
  "addresses_and_locations_shown": ["any store address, city, or street visible in the image/video, noting vertical position e.g. bottom 19% (top 81%)"],
  "key_creative_tags": ["concise factual tags summarizing opening hook, visual layout, offer/price/discount cues, CTA cues"]
}`;

function loadJson(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function saveJson(filePath, data) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function splitMediaPaths(mediaPathField) {
  if (!mediaPathField) return [];
  return String(mediaPathField)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.mp4') return 'video/mp4';
  return 'application/octet-stream';
}

export class MediaAnalyzer {
  constructor(geminiClient, datasetDir = DATASET_DIR) {
    this.gemini = geminiClient;
    this.datasetDir = datasetDir;
    this.adCache = loadJson(CACHE_FILE);
    this.mediaPathCache = loadJson(MEDIA_PATH_CACHE_FILE);
    this.inFlightByMediaKey = new Map();
  }

  async analyzeAd(ad) {
    if (!ad) return null;
    if (this.adCache[ad.ad_id]) return this.adCache[ad.ad_id];

    const mediaKey = (ad.media_path || '').trim();
    if (!mediaKey) {
      const entry = {
        ad_id: ad.ad_id,
        media_type: 'text_only',
        visible_text_and_overlays: [],
        visual_scenes: [],
        product_and_sku_details: 'Text-only ad (no image or video media attached).',
        works_without_sound: true,
        soundless_opening_summary: ad.ad_copy || '',
        addresses_and_locations_shown: [],
        key_creative_tags: ['text_only'],
      };
      this.adCache[ad.ad_id] = entry;
      saveJson(CACHE_FILE, this.adCache);
      return entry;
    }

    if (this.mediaPathCache[mediaKey]) {
      const result = { ...this.mediaPathCache[mediaKey], ad_id: ad.ad_id };
      this.adCache[ad.ad_id] = result;
      saveJson(CACHE_FILE, this.adCache);
      return result;
    }

    if (!this.inFlightByMediaKey.has(mediaKey)) {
      const p = this._analyzeMediaKey(mediaKey, ad).finally(() => this.inFlightByMediaKey.delete(mediaKey));
      this.inFlightByMediaKey.set(mediaKey, p);
    }
    const mediaResult = await this.inFlightByMediaKey.get(mediaKey);
    const result = { ...mediaResult, ad_id: ad.ad_id };
    this.adCache[ad.ad_id] = result;
    saveJson(CACHE_FILE, this.adCache);
    return result;
  }

  async _analyzeMediaKey(mediaKey, sampleAd) {
    const relPaths = splitMediaPaths(mediaKey);
    const parts = [
      {
        text: `Analyze creative media asset for brand=${sampleAd.brand}, campaign=${sampleAd.campaign_id}.\nMedia files (${relPaths.length}): ${relPaths.join(', ')}\nPay close attention to: exact text overlays, store addresses/cities and their exact vertical position (e.g., top 76% vs bottom 24% / top 81%), exact product/model/flavor/cup counts, and for videos exact timestamps (e.g. 00:00-00:03) and whether key instructions appear visually without sound.`,
      },
    ];

    for (const rel of relPaths) {
      const abs = path.join(this.datasetDir, rel);
      if (!fs.existsSync(abs)) {
        parts.push({ text: `[Missing media file: ${rel}]` });
        continue;
      }
      const bytes = fs.readFileSync(abs);
      parts.push({
        inlineData: {
          mimeType: getMimeType(abs),
          data: bytes.toString('base64'),
        },
      });
    }

    const { json } = await this.gemini.generateJson({
      model: CONFIG.mediaModel,
      fallbackModels: CONFIG.mediaFallbackModels,
      phase: 'media_vlm',
      systemInstruction: MEDIA_SYSTEM_PROMPT,
      contents: [{ role: 'user', parts }],
      temperature: 0.0,
    });

    this.mediaPathCache[mediaKey] = json;
    saveJson(MEDIA_PATH_CACHE_FILE, this.mediaPathCache);
    return json;
  }

  async prewarmAds(ads, concurrency = 3) {
    for (const ad of ads) {
      const k = (ad.media_path || '').trim();
      if (k && this.adCache[ad.ad_id] && !this.mediaPathCache[k]) {
        const { ad_id, ...rest } = this.adCache[ad.ad_id];
        this.mediaPathCache[k] = rest;
      }
    }
    saveJson(MEDIA_PATH_CACHE_FILE, this.mediaPathCache);

    const uniqueByMedia = new Map();
    for (const ad of ads) {
      const k = (ad.media_path || '').trim();
      if (!k) {
        await this.analyzeAd(ad);
        continue;
      }
      if (!this.mediaPathCache[k] && !uniqueByMedia.has(k)) {
        uniqueByMedia.set(k, ad);
      }
    }

    const pending = Array.from(uniqueByMedia.values());
    if (!pending.length) {
      for (const ad of ads) await this.analyzeAd(ad);
      return;
    }

    console.log(`Unique uncached media assets to inspect via VLM: ${pending.length}`);
    let idx = 0;
    let done = 0;
    const workers = Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
      while (idx < pending.length) {
        const ad = pending[idx++];
        await this.analyzeAd(ad);
        done++;
        if (done % 10 === 0 || done === pending.length) {
          console.log(`VLM media inspected: ${done}/${pending.length}`);
        }
      }
    });
    await Promise.all(workers);

    for (const ad of ads) {
      await this.analyzeAd(ad);
    }
  }
}
