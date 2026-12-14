import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { DATASET_DIR } from './config.js';

/**
 * A report is usable as settled evidence only when its settlement date is
 * absent (the source does not require a separate settlement event) or is on
 * or before the request cutoff. Publication alone is not settlement.
 */
export function isSettledByCutoff(report, asOf) {
  if (!report) return false;
  const hasValue = report.count !== null && report.count !== undefined
    ? true
    : report.numerator !== null && report.numerator !== undefined
      && report.denominator !== null && report.denominator !== undefined;
  if (!hasValue) return false;
  return !report.settles_on || String(report.settles_on) <= String(asOf);
}

export class CampaignDataToolbox {
  constructor(datasetDir = DATASET_DIR) {
    this.datasetDir = datasetDir;
    this.dbs = {
      scopes: new DatabaseSync(path.join(datasetDir, 'case_scopes.sqlite'), { readOnly: true }),
      ads: new DatabaseSync(path.join(datasetDir, 'ads.sqlite'), { readOnly: true }),
      deliveries: new DatabaseSync(path.join(datasetDir, 'delivery_report.sqlite'), { readOnly: true }),
      outcomes: new DatabaseSync(path.join(datasetDir, 'outcome_reports.sqlite'), { readOnly: true }),
      secondary: new DatabaseSync(path.join(datasetDir, 'secondary_reports.sqlite'), { readOnly: true }),
      limits: new DatabaseSync(path.join(datasetDir, 'ad_limits.sqlite'), { readOnly: true }),
      ab: new DatabaseSync(path.join(datasetDir, 'ab_tests.sqlite'), { readOnly: true }),
      video: new DatabaseSync(path.join(datasetDir, 'video_segment_metrics.sqlite'), { readOnly: true }),
    };
    this.briefCache = this._loadAllBriefs();
  }

  close() {
    for (const db of Object.values(this.dbs)) db.close();
  }

  _loadAllBriefs() {
    const briefsDir = path.join(this.datasetDir, 'campaign_briefs');
    const map = new Map();
    for (const file of fs.readdirSync(briefsDir)) {
      if (!file.endsWith('.md')) continue;
      const content = fs.readFileSync(path.join(briefsDir, file), 'utf8');
      const m = content.match(/\*\*Campaign ID\*\*\s*`(campaign_\d+)`/);
      if (m) {
        map.set(m[1], { filename: file, text: content });
      }
    }
    return map;
  }

  getCampaignBrief(campaignId) {
    return this.briefCache.get(campaignId) || null;
  }

  getAdsForCampaign(campaignId) {
    return this.dbs.ads.prepare('SELECT * FROM ads WHERE campaign_id = ?').all(campaignId);
  }

  getAd(adId) {
    return this.dbs.ads.prepare('SELECT * FROM ads WHERE ad_id = ?').get(adId) || null;
  }

  getCaseScopes(caseId) {
    const rows = this.dbs.scopes.prepare('SELECT * FROM case_scopes WHERE case_id = ? ORDER BY scope_id').all(caseId);
    return {
      all: rows,
      eligible: rows.filter((r) => r.eligible === 1),
      ineligible: rows.filter((r) => r.eligible !== 1),
    };
  }

  /**
   * Returns active + historical ad_limits as of `asOf`.
   * Temporal rule: only records with reported_on <= asOf are visible.
   * Among those, an active limit requires effective_on <= asOf (picking latest effective_on, then latest reported_on).
   */
  getAdLimits(scopeIds, asOf) {
    if (!scopeIds.length) return { activeByScopeAd: new Map(), allVisible: [], futureLimits: [] };
    const placeholders = scopeIds.map(() => '?').join(',');
    const rows = this.dbs.limits
      .prepare(`SELECT * FROM ad_limits WHERE scope_id IN (${placeholders}) AND reported_on <= ? ORDER BY effective_on ASC, reported_on ASC, limit_id ASC`)
      .all(...scopeIds, asOf);

    const activeByScopeAd = new Map();
    const futureLimits = [];

    for (const row of rows) {
      if (row.effective_on <= asOf) {
        const key = `${row.scope_id}::${row.ad_id}`;
        activeByScopeAd.set(key, row);
      } else {
        futureLimits.push(row);
      }
    }
    return { activeByScopeAd, allVisible: rows, futureLimits };
  }

  _isNonAuthoritativeOutcomeReport(report) {
    const def = (report.measurement_definition || '').toLowerCase();
    return (
      def.includes('operational dashboard export') ||
      def.includes('dashboard placeholder') ||
      def.includes('provisional browser-session completions') ||
      def.includes('incomplete')
    );
  }

  getDeliveriesAndReports(scopeIds, asOf, targetOutcomeEvent, targetSecondaryMetric) {
    if (!scopeIds.length) return [];
    const placeholders = scopeIds.map(() => '?').join(',');
    const deliveries = this.dbs.deliveries
      .prepare(`SELECT * FROM delivery_report WHERE scope_id IN (${placeholders}) AND delivery_date <= ? ORDER BY delivery_id`)
      .all(...scopeIds, asOf);

    const results = [];
    for (const d of deliveries) {
      const outcomes = this.dbs.outcomes
        .prepare('SELECT * FROM outcome_reports WHERE delivery_id = ? AND reported_on <= ? ORDER BY reported_on ASC, report_id ASC')
        .all(d.delivery_id, asOf);

      const secondaries = this.dbs.secondary
        .prepare('SELECT * FROM secondary_reports WHERE delivery_id = ? AND reported_on <= ? ORDER BY reported_on ASC, report_id ASC')
        .all(d.delivery_id, asOf);

      // Select authoritative outcome report for targetOutcomeEvent (or any stage='outcome')
      // Never substitute a different funnel/outcome event when the requested
      // success_event is absent. A nearby event is not a valid proxy.
      const candidates = outcomes.filter(
        (o) => o.stage === 'outcome' && o.event === targetOutcomeEvent
      );

      const authoritativeCandidates = candidates.filter((o) => !this._isNonAuthoritativeOutcomeReport(o));
      const authoritativeOutcome =
        authoritativeCandidates.length > 0
          ? authoritativeCandidates[authoritativeCandidates.length - 1]
          : candidates.length > 0
          ? candidates[candidates.length - 1]
          : null;

      // Also pick latest secondary report per metric
      const secondaryByMetric = new Map();
      for (const s of secondaries) {
        secondaryByMetric.set(s.metric, s);
      }

      const primarySecondary = secondaryByMetric.get(targetSecondaryMetric) || null;

      const videoSegments = this.dbs.video
        .prepare('SELECT * FROM video_segment_metrics WHERE delivery_id = ? AND reported_on <= ? ORDER BY segment_start_ms ASC')
        .all(d.delivery_id, asOf)
        .map((seg) => ({
          ...seg,
          start_sec: seg.segment_start_ms / 1000,
          end_sec: seg.segment_end_ms / 1000,
          cta_per_100_starts: seg.playbacks_at_start > 0 ? Number(((seg.cta_clicks / seg.playbacks_at_start) * 100).toFixed(2)) : null,
        }));

      results.push({
        delivery: d,
        ad: this.getAd(d.ad_id),
        all_outcome_reports: outcomes,
        authoritative_outcome: authoritativeOutcome,
        authoritative_outcome_settled: isSettledByCutoff(authoritativeOutcome, asOf),
        all_secondary_reports: Array.from(secondaryByMetric.values()).map((r) => ({
          ...r,
          settled_by_cutoff: isSettledByCutoff(r, asOf),
        })),
        primary_secondary_report: primarySecondary
          ? { ...primarySecondary, settled_by_cutoff: isSettledByCutoff(primarySecondary, asOf) }
          : null,
        video_segments: videoSegments,
      });
    }
    return results;
  }

  getAbTestsForDeliveries(deliveryIds, asOf) {
    if (!deliveryIds.length) return [];
    const placeholders = deliveryIds.map(() => '?').join(',');
    const compRows = this.dbs.ab
      .prepare(`SELECT DISTINCT comparison_id FROM ab_tests WHERE delivery_id IN (${placeholders}) AND reported_on <= ?`)
      .all(...deliveryIds, asOf);

    const tests = [];
    for (const { comparison_id } of compRows) {
      const armRows = this.dbs.ab
        .prepare('SELECT * FROM ab_tests WHERE comparison_id = ? AND reported_on <= ? ORDER BY arm_id, delivery_id')
        .all(comparison_id, asOf);
      tests.push({ comparison_id, arms: armRows });
    }
    return tests;
  }

  getReferenceExtract(deliveryId, asOf) {
    const d = this.dbs.deliveries.prepare('SELECT * FROM delivery_report WHERE delivery_id = ?').get(deliveryId);
    if (!d) return null;
    const scope = this.dbs.scopes.prepare('SELECT * FROM case_scopes WHERE scope_id = ?').get(d.scope_id);
    const ad = this.getAd(d.ad_id);
    const outcomes = this.dbs.outcomes
      .prepare('SELECT * FROM outcome_reports WHERE delivery_id = ? AND reported_on <= ? ORDER BY reported_on ASC')
      .all(deliveryId, asOf);
    const secondaries = this.dbs.secondary
      .prepare('SELECT * FROM secondary_reports WHERE delivery_id = ? AND reported_on <= ? ORDER BY reported_on ASC')
      .all(deliveryId, asOf);
    const videoSegments = this.dbs.video
      .prepare('SELECT * FROM video_segment_metrics WHERE delivery_id = ? AND reported_on <= ? ORDER BY segment_start_ms ASC')
      .all(deliveryId, asOf);
    return { delivery: d, scope, ad, outcomes, secondaries, video_segments: videoSegments };
  }

  getPeerDeliveriesForCampaign(campaignId, asOf) {
    const peerAds = this.dbs.ads.prepare("SELECT * FROM ads WHERE campaign_id = ? AND ad_source = 'peer'").all(campaignId);
    const out = [];
    for (const ad of peerAds) {
      const delivs = this.dbs.deliveries
        .prepare('SELECT * FROM delivery_report WHERE ad_id = ? AND delivery_date <= ? ORDER BY delivery_date DESC')
        .all(ad.ad_id, asOf);
      for (const d of delivs) {
        out.push(this.getReferenceExtract(d.delivery_id, asOf));
      }
    }
    return out;
  }
}
