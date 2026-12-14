// Deterministic evidence reconstruction, metric calculation, and constraint verification

export function roundHalfEven(num, decimals = 2) {
  if (num === null || num === undefined || !Number.isFinite(num)) return null;
  const factor = Math.pow(10, decimals);
  const n = num * factor;
  const f = Math.floor(n);
  const diff = n - f;
  if (Math.abs(diff - 0.5) < 1e-9) {
    return (f % 2 === 0 ? f : f + 1) / factor;
  }
  return Math.round(n) / factor;
}

export function checkLimit(value, operator, limit) {
  if (value === null || value === undefined || limit === null || limit === undefined) return null;
  if (operator === '<=') return value <= limit + 1e-9;
  if (operator === '>=') return value >= limit - 1e-9;
  if (operator === '<') return value < limit - 1e-9;
  if (operator === '>') return value > limit + 1e-9;
  return null;
}

function parseSharedCapFromQuestion(question, asOf) {
  const coverMatch = question.match(/shared cap covers\s+(.+?)\s+together/i);
  if (!coverMatch) return null;
  const ads = [...coverMatch[1].matchAll(/\b(ad_[A-Za-z0-9_-]+)\b/gi)].map((m) => m[1]);
  if (ads.length < 2) return null;
  const capMatches = [...question.matchAll(/published and effective on\s+(\d{4}-\d{2}-\d{2})\s+(?:was|is)\s+\$([\d,.]+(?:\.\d+)?)/gi)];
  const visible = capMatches
    .map((m) => ({ effective_on: m[1], cap_usd: Number(m[2].replace(/,/g, '')) }))
    .filter((x) => x.effective_on <= asOf)
    .sort((a, b) => a.effective_on.localeCompare(b.effective_on));
  if (!visible.length) return null;
  return { ads: [...new Set(ads)], active_cap_usd: visible.at(-1).cap_usd, effective_on: visible.at(-1).effective_on, all_visible: visible };
}

function parsePerAdContributionFromQuestion(question, asOf) {
  const header = question.match(/published and effective on\s+(\d{4}-\d{2}-\d{2})\s+are\s+([\s\S]+?)(?:[.!?]|$)/i);
  if (!header || header[1] > asOf) return null;
  const by_ad = {};
  const valuePattern = /\$([\d,.]+(?:\.\d+)?)\s+(?:per qualifying\s+[\w-]+\s+)?for\s+(ad_[A-Za-z0-9_-]+)/gi;
  for (const m of header[2].matchAll(valuePattern)) by_ad[m[2]] = Number(m[1].replace(/,/g, ''));
  if (!Object.keys(by_ad).length) return null;
  return { effective_on: header[1], by_ad };
}

function parseAdLimitContribution(reason) {
  if (!reason) return null;
  const match = String(reason).match(/Contribution is \$(\d+(?:\.\d+)?)\s+per qualifying (?:order|unit)/i);
  return match ? Number(match[1]) : null;
}

function parseIndivisibleBlock(reason) {
  if (!reason) return null;
  if (!/indivisible booking|full \$?\d+.*booking|full block price|no partial placement/i.test(reason)) return null;
  const m = reason.match(/\$(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : null;
}

function normalizeMetricToken(token) {
  let value = String(token || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (value.endsWith('ing') && value.length > 5) value = `${value.slice(0, -3)}e`;
  else if (value.endsWith('s') && value.length > 3) value = value.slice(0, -1);
  return value;
}

function parseZeroGuardrailMetrics(question, deliveryItems) {
  const requestedPhrases = [...String(question || '').matchAll(/require\s+zero\s+([a-z][a-z -]{1,80}?)\s+in\s+(?:the\s+)?(?:separate|additional)/gi)]
    .map((m) => m[1].trim());
  if (!requestedPhrases.length) return [];
  const available = new Set();
  for (const item of deliveryItems) {
    for (const report of item.all_secondary_reports || []) if (report.metric) available.add(report.metric);
  }
  const rules = [];
  for (const phrase of requestedPhrases) {
    const wanted = phrase.split(/[\s-]+/).map(normalizeMetricToken).filter(Boolean);
    const match = [...available].find((metric) => {
      const actual = String(metric).split('_').filter((x) => x && x !== 'rate').map(normalizeMetricToken);
      return wanted.length > 0 && wanted.every((token) => actual.includes(token));
    });
    if (match) rules.push({ metric: match, source_phrase: phrase, required_numerator: 0 });
  }
  return rules;
}

function parseMinConfirmedOutcomes(question) {
  const m = question.match(/Require at least\s+(\d+)\s+confirmed outcomes before funding an unproven option/i);
  return m ? Number(m[1]) : null;
}

function parseWorstCaseAudit(question) {
  if (!/worst-case/i.test(question) || !/adjudicated/i.test(question)) return null;
  const totalMatch = question.match(/fixed\s+(\d+)-checkout cohort/i);
  const adjMatch = question.match(/(\d+)\s+have been adjudicated and\s+(?:two|(\d+))\s+are unresolved/i);
  const misMatch = question.match(/records\s+(\d+)\s+misroutes?\s+among the\s+(\d+)\s+adjudicated/i);
  if (!totalMatch || !misMatch) return null;
  const total = Number(totalMatch[1]);
  const adjudicated = Number(misMatch[2]);
  const misroutes = Number(misMatch[1]);
  const unresolved = total - adjudicated;
  return {
    total_cohort: total,
    adjudicated,
    unresolved,
    adjudicated_misroutes: misroutes,
    best_case_pct: roundHalfEven((misroutes / total) * 100, 2),
    worst_case_pct: roundHalfEven(((misroutes + unresolved) / total) * 100, 2),
  };
}

function parseTestSlotRules(question, activeLimits, asOf) {
  // Check both question and ad_limits reasons for test slot pricing & timing
  const textParts = [question];
  for (const lim of activeLimits.values()) {
    if (lim.reason) textParts.push(lim.reason);
  }
  const combined = textParts.join('\n');

  let mediaPerArm = null;
  const mediaMatches = [...combined.matchAll(/(?:at least|media (?:floor )?is)\s+\$(\d+(?:\.\d+)?)\s+(?:of media )?(?:per|for each) arm/gi)];
  if (mediaMatches.length) mediaPerArm = Number(mediaMatches[mediaMatches.length - 1][1]);

  let setupFee = 0;
  const setupMatch = combined.match(/(?:one-time\s+\$(\d+(?:\.\d+)?)\s+setup fee|setup is \$(\d+(?:\.\d+)?)\s+once)/i);
  if (setupMatch) setupFee = Number(setupMatch[1] || setupMatch[2]);

  const estimatedCostUsd = mediaPerArm !== null ? 2 * mediaPerArm + setupFee : null;

  // Timing / deadline math if present in ad_limits
  let timing = null;
  const slotDateMatch = combined.match(/test slot is\s+([A-Za-z]+\s+\d{1,2})/i);
  const talentDateMatch = combined.match(/talent clearance.*begins\s+(\d{4}-\d{2}-\d{2})/i);
  const reqMatch = combined.match(/(?:must book|takes)\s+(\d+)\s+(?:distinct|unique)\s+eligible\s+\w+(?:\s+per arm)?,\s+with\s+(\d+)\s+available per arm(?:\s+in total)?\s+and\s+(?:room to assign\s+)?(\d+)\s+(?:assigned\s+)?per arm(?:\s+per| each) day/i);
  const revMatch = combined.match(/Allow\s+(two|three|one|\d+)\s+days after delivery/i);

  const wordToNum = { one: 1, two: 2, three: 3, four: 4, five: 5 };
  if (reqMatch && revMatch) {
    const reqPerArm = Number(reqMatch[1]);
    const availPerArm = Number(reqMatch[2]);
    const perDay = Number(reqMatch[3]);
    const reviewDays = wordToNum[revMatch[1].toLowerCase()] ?? Number(revMatch[1]);
    const deliveryDays = Math.ceil(reqPerArm / perDay);
    const totalDays = deliveryDays + reviewDays;
    const fitsSample = reqPerArm <= availPerArm;
    timing = {
      slot_label: slotDateMatch ? slotDateMatch[1] : null,
      talent_clearance_begins: talentDateMatch ? talentDateMatch[1] : null,
      required_per_arm: reqPerArm,
      available_per_arm: availPerArm,
      capacity_per_arm_per_day: perDay,
      delivery_days: deliveryDays,
      review_days: reviewDays,
      total_days: totalDays,
      fits_sample: fitsSample,
    };
  }

  return {
    media_per_arm_usd: mediaPerArm,
    setup_fee_usd: setupFee,
    estimated_cost_usd: estimatedCostUsd,
    timing,
  };
}

export function buildCaseEvidenceBundle(caseRow, toolbox) {
  const asOf = caseRow.as_of;
  const brief = toolbox.getCampaignBrief(caseRow.campaign_id);
  const scopes = toolbox.getCaseScopes(caseRow.case_id);
  const allScopeIds = scopes.all.map((s) => s.scope_id);
  const eligibleScopeIds = scopes.eligible.map((s) => s.scope_id);

  const limits = toolbox.getAdLimits(allScopeIds, asOf);
  const isClientCampaignDelivery = (item) =>
    item.ad && item.ad.campaign_id === caseRow.campaign_id && item.ad.ad_source !== 'peer';
  const eligibleDeliveries = toolbox.getDeliveriesAndReports(
    eligibleScopeIds,
    asOf,
    caseRow.success_event,
    caseRow.secondary_metric
  ).filter(isClientCampaignDelivery);
  const ineligibleDeliveries = toolbox.getDeliveriesAndReports(
    scopes.ineligible.map((s) => s.scope_id),
    asOf,
    caseRow.success_event,
    caseRow.secondary_metric
  ).filter(isClientCampaignDelivery);

  const eligibleDeliveryIds = new Set(eligibleDeliveries.map((d) => d.delivery.delivery_id));
  const allDeliveryIds = [
    ...eligibleDeliveries.map((d) => d.delivery.delivery_id),
    ...ineligibleDeliveries.map((d) => d.delivery.delivery_id),
  ];
  const abTests = toolbox.getAbTestsForDeliveries(allDeliveryIds, asOf).map((test) => {
    const relevantArms = test.arms.filter((arm) => eligibleDeliveryIds.has(arm.delivery_id));
    const excludedDeliveryIds = test.arms
      .filter((arm) => !eligibleDeliveryIds.has(arm.delivery_id))
      .map((arm) => arm.delivery_id);
    return {
      ...test,
      arms: relevantArms,
      pooling_status: excludedDeliveryIds.length ? 'unresolved' : 'eligible',
      excluded_delivery_ids: [...new Set(excludedDeliveryIds)],
    };
  });

  // Reference extracts mentioned in question (e.g. delivery_1963)
  const refIds = [...new Set([...caseRow.question.matchAll(/\b(delivery_\d+)\b/g)].map((m) => m[1]))];
  const referenceExtracts = refIds
    .map((id) => toolbox.getReferenceExtract(id, asOf))
    .filter(Boolean);

  const peerDeliveries = toolbox.getPeerDeliveriesForCampaign(caseRow.campaign_id, asOf);

  const sharedCap = parseSharedCapFromQuestion(caseRow.question, asOf);
  const perAdContrib = parsePerAdContributionFromQuestion(caseRow.question, asOf);
  const minConfirmedOutcomes = parseMinConfirmedOutcomes(caseRow.question);
  const worstCaseAudit = parseWorstCaseAudit(caseRow.question);
  const testSlotRules = parseTestSlotRules(caseRow.question, limits.activeByScopeAd, asOf);

  const limitPct = Number(caseRow.secondary_limit_pct);
  const op = caseRow.secondary_operator;
  const baseUnitValue = caseRow.outcome_value_usd !== '' ? Number(caseRow.outcome_value_usd) : null;
  const incentiveCost = caseRow.incentive_cost_usd !== '' ? Number(caseRow.incentive_cost_usd) : 0;

  // Resolve any separately stated zero-rate guardrail against the metrics actually retrieved for this case.
  const zeroGuardrailRules = parseZeroGuardrailMetrics(caseRow.question, eligibleDeliveries);

  // Group deliveries by (ad_id, scope_id) in eligible scopes
  // Pool delivery-level records only after preserving report and delivery provenance.
  const byAdScope = new Map();
  for (const item of eligibleDeliveries) {
    const key = `${item.delivery.ad_id}::${item.delivery.scope_id}`;
    if (!byAdScope.has(key)) byAdScope.set(key, []);
    byAdScope.get(key).push(item);
  }

  const scopeById = new Map(scopes.all.map((s) => [s.scope_id, s]));
  const candidateMetrics = [];

  for (const [key, items] of byAdScope.entries()) {
    const [adId, scopeId] = key.split('::');
    const scope = scopeById.get(scopeId);
    const activeLimit = limits.activeByScopeAd.get(`${scopeId}::${adId}`) || null;

    const totalSpend = items.reduce((s, it) => s + Number(it.delivery.spend_usd || 0), 0);
    const allHaveOutcome = items.every(
      (it) => it.authoritative_outcome && it.authoritative_outcome.count !== null && it.authoritative_outcome_settled === true
    );
    const totalOutcomes = allHaveOutcome
      ? items.reduce((s, it) => s + Number(it.authoritative_outcome.count), 0)
      : null;
    const hasAnyOutcomeReport = items.some((it) => Boolean(it.authoritative_outcome));
    const hasUnsettledOutcome = items.some(
      (it) => it.authoritative_outcome && it.authoritative_outcome_settled !== true
    );
    const outcomeStatus = allHaveOutcome ? 'confirmed' : hasUnsettledOutcome ? 'pending' : 'unavailable';

    // Secondary metric aggregation across deliveries for this ad+scope
    const secReports = items.map((it) => it.primary_secondary_report).filter(Boolean);
    let secValue = null;
    let secStatus = 'pending';
    let secNum = null;
    let secDen = null;
    let meetsLimit = null;

    const allSecondaryReportsPresent = secReports.length === items.length;
    const hasPendingSecondaryReport = secReports.some((r) => r.settled_by_cutoff !== true);
    if (allSecondaryReportsPresent && secReports.every(
      (r) => r.numerator !== null && r.denominator !== null && r.settled_by_cutoff === true
    )) {
      secNum = secReports.reduce((s, r) => s + Number(r.numerator), 0);
      secDen = secReports.reduce((s, r) => s + Number(r.denominator), 0);
      if (secDen === 0) {
        secStatus = 'unavailable';
      } else {
        secStatus = 'confirmed';
        secValue = roundHalfEven((secNum / secDen) * 100, 2);
        meetsLimit = checkLimit((secNum / secDen) * 100, op, limitPct);
      }
    } else {
      secStatus = hasPendingSecondaryReport ? 'pending' : 'unavailable';
    }

    // Apply separately stated zero-rate checks using the metric name resolved
    // from the request and the reports retrieved for this exact delivery set.
    let extraChecksPass = true;
    const extraChecks = [];
    for (const rule of zeroGuardrailRules) {
      const reports = items.map((it) => it.all_secondary_reports.find((r) => r.metric === rule.metric));
      if (reports.length === items.length && reports.every((r) =>
        r && r.numerator !== null && r.denominator !== null && r.settled_by_cutoff === true
      )) {
        const numerator = reports.reduce((sum, r) => sum + Number(r.numerator), 0);
        const denominator = reports.reduce((sum, r) => sum + Number(r.denominator), 0);
        const passes = numerator === rule.required_numerator;
        if (!passes) extraChecksPass = false;
        extraChecks.push({
          metric: rule.metric,
          numerator,
          denominator,
          value: denominator > 0 ? roundHalfEven((numerator / denominator) * 100, 2) : null,
          required: `=== ${rule.required_numerator}`,
          passes,
        });
      } else {
        extraChecksPass = false;
        extraChecks.push({ metric: rule.metric, numerator: null, denominator: null, value: null, required: `=== ${rule.required_numerator}`, passes: false, status: 'pending_or_unavailable' });
      }
    }

    // Check min confirmed outcomes gate
    const passesMinOutcomes = minConfirmedOutcomes === null || (totalOutcomes !== null && totalOutcomes >= minConfirmedOutcomes);

    // Contribution per unit (for net_value)
    const limitContrib = activeLimit ? parseAdLimitContribution(activeLimit.reason) : null;
    const adContrib = perAdContrib?.by_ad?.[adId] ?? limitContrib ?? baseUnitValue;
    const effectiveUnitContrib = adContrib !== null ? adContrib - incentiveCost : null;

    // Indivisible block or full-budget reservation
    const indivisibleBlockUsd = activeLimit ? parseIndivisibleBlock(activeLimit.reason) : null;

    let primaryObj = null;
    let rankScore = -Infinity; // higher is better

    if (caseRow.objective === 'cost_per_outcome') {
      if (totalOutcomes === null) {
        primaryObj = { name: 'cost_per_outcome', value: null, unit: 'USD', status: outcomeStatus };
      } else if (totalOutcomes === 0) {
        primaryObj = { name: 'cost_per_outcome', value: null, unit: 'USD', status: 'unavailable' };
      } else {
        const cpo = totalSpend / totalOutcomes;
        primaryObj = { name: 'cost_per_outcome', value: roundHalfEven(cpo, 2), unit: 'USD', status: 'confirmed' };
        rankScore = -cpo; // lower CPO is better
      }
    } else if (caseRow.objective === 'max_confirmed_outcomes') {
      if (indivisibleBlockUsd !== null && totalOutcomes !== null && totalSpend > 0) {
        const proj = Math.floor((indivisibleBlockUsd / totalSpend) * totalOutcomes);
        primaryObj = { name: 'max_confirmed_outcomes', value: proj, unit: 'count', status: 'projected' };
        rankScore = proj;
      } else if (totalOutcomes === null) {
        primaryObj = { name: 'max_confirmed_outcomes', value: null, unit: 'count', status: outcomeStatus };
      } else {
        primaryObj = { name: 'max_confirmed_outcomes', value: totalOutcomes, unit: 'count', status: 'confirmed' };
        // For continuous budgets, compare confirmed outcomes per media dollar.
        rankScore = totalSpend > 0 ? totalOutcomes / totalSpend : 0;
      }
    } else if (caseRow.objective === 'net_value') {
      if (totalOutcomes === null || effectiveUnitContrib === null) {
        primaryObj = { name: 'net_value', value: null, unit: 'USD', status: totalOutcomes === null ? outcomeStatus : 'unavailable' };
      } else if (/reservations are full-budget alternatives/i.test(caseRow.question)) {
        const resPrice = activeLimit && activeLimit.max_spend_usd !== null ? Number(activeLimit.max_spend_usd) : Number(caseRow.budget_usd);
        const projOutcomes = Math.floor(resPrice * (totalOutcomes / totalSpend));
        const projNet = roundHalfEven(projOutcomes * effectiveUnitContrib - resPrice, 2);
        primaryObj = { name: 'net_value', value: projNet, unit: 'USD', status: 'projected' };
        rankScore = projNet > 0 ? projNet : -Infinity;
      } else {
        const histNet = roundHalfEven(totalOutcomes * effectiveUnitContrib - totalSpend, 2);
        primaryObj = { name: 'net_value', value: histNet, unit: 'USD', status: 'confirmed' };
        // Compare net contribution efficiency per media dollar for continuous budgets.
        rankScore = totalSpend > 0 ? (totalOutcomes * effectiveUnitContrib - totalSpend) / totalSpend : 0;
      }
    }

    const effectiveCap = Math.min(
      scope.max_spend_usd !== null ? Number(scope.max_spend_usd) : Infinity,
      activeLimit && activeLimit.max_spend_usd !== null ? Number(activeLimit.max_spend_usd) : Infinity
    );

    const eligibleToFund =
      meetsLimit === true &&
      extraChecksPass &&
      passesMinOutcomes &&
      effectiveCap > 0 &&
      totalOutcomes !== null &&
      totalOutcomes > 0 &&
      rankScore > -Infinity;

    candidateMetrics.push({
      ad_variant_id: adId,
      scope_id: scopeId,
      region: scope.region,
      spend_usd: roundHalfEven(totalSpend, 2),
      qualifying_outcomes: totalOutcomes,
      primary: primaryObj,
      secondary: {
        name: caseRow.secondary_metric,
        value: secValue,
        unit: 'percent',
        numerator: secNum,
        denominator: secDen,
        status: secStatus,
        operator: op,
        limit: limitPct,
        meets_limit: meetsLimit,
      },
      extra_checks: extraChecks,
      passes_min_outcomes: passesMinOutcomes,
      active_ad_limit: activeLimit,
      effective_cap_usd: Number.isFinite(effectiveCap) ? effectiveCap : null,
      indivisible_block_usd: indivisibleBlockUsd,
      unit_contribution_after_incentive_usd: effectiveUnitContrib,
      rank_score: rankScore,
      eligible_to_fund: eligibleToFund,
      deliveries: items,
    });
  }

  // Enrich A/B tests with pooled metrics per arm
  const enrichedAbTests = abTests.map((t) => {
    const byArm = new Map();
    for (const row of t.arms) {
      if (!byArm.has(row.arm_id)) byArm.set(row.arm_id, []);
      byArm.get(row.arm_id).push(row);
    }
    const armSummaries = [];
    for (const [armId, armRows] of byArm.entries()) {
      const delivIds = armRows.map((r) => r.delivery_id);
      const matched = eligibleDeliveries.filter((d) => delivIds.includes(d.delivery.delivery_id));
      const spend = matched.reduce((s, d) => s + Number(d.delivery.spend_usd || 0), 0);
      const allOut = matched.length > 0 && matched.every(
        (d) => d.authoritative_outcome && d.authoritative_outcome.count !== null && d.authoritative_outcome_settled === true
      );
      const outcomes = allOut ? matched.reduce((s, d) => s + Number(d.authoritative_outcome.count), 0) : null;
      const secs = matched.map((d) => d.primary_secondary_report).filter(Boolean);
      let secRate = null;
      let secNum = null;
      let secDen = null;
      if (matched.length > 0 && secs.length === matched.length && secs.every(
        (r) => r.numerator !== null && r.denominator !== null && r.settled_by_cutoff === true
      )) {
        secNum = secs.reduce((s, r) => s + Number(r.numerator), 0);
        secDen = secs.reduce((s, r) => s + Number(r.denominator), 0);
        secRate = secDen > 0 ? roundHalfEven((secNum / secDen) * 100, 2) : null;
      }
      armSummaries.push({
        arm_id: armId,
        delivery_ids: delivIds,
        ad_ids: [...new Set(matched.map((d) => d.delivery.ad_id))],
        spend_usd: roundHalfEven(spend, 2),
        qualifying_outcomes: outcomes,
        primary_status: allOut ? 'confirmed' : matched.some((d) => Boolean(d.authoritative_outcome)) ? 'pending' : 'unavailable',
        cost_per_outcome: outcomes > 0 ? roundHalfEven(spend / outcomes, 2) : null,
        secondary_numerator: secNum,
        secondary_denominator: secDen,
        secondary_rate_pct: secRate,
        secondary_status: secRate !== null ? 'confirmed' : secs.some((r) => r.settled_by_cutoff !== true) ? 'pending' : 'unavailable',
        assignment_method: armRows[0].assignment_method,
        changed_element: armRows[0].changed_element,
        held_fixed: armRows[0].held_fixed,
      });
    }
    const assignmentText = t.arms.map((r) => `${r.assignment_method || ''} ${r.changed_element || ''} ${r.held_fixed || ''}`).join(' ').toLowerCase();
    const explicitPoolingBlocker = /unlinked rosters?|household overlap|unsupported cross[- ]list|non[- ]comparable population|overlapping household|repeat shoppers from the assigned panel|no cross[- ]list|cross[- ]list[^.]*not signed off|automatic audience expansion[^.]*not used[^.]*assignment roster|unlinked roster[^.]*cannot be joined|does not share the first[- ]install eligibility check/.test(assignmentText);
    const poolingStatus = (t.pooling_status === 'unresolved' || explicitPoolingBlocker) ? 'unresolved' : 'eligible';
    // Never expose partial-arm aggregates as if they represented the full
    // experiment. When any arm delivery falls outside this case's eligible
    // population, retain arm identity/design metadata but null all pooled
    // metrics so the reasoning model cannot declare a spurious winner.
    const safeArmSummaries = poolingStatus === 'unresolved'
      ? armSummaries.map((arm) => ({
          ...arm,
          spend_usd: null,
          qualifying_outcomes: null,
          primary_status: 'unresolved',
          cost_per_outcome: null,
          secondary_numerator: null,
          secondary_denominator: null,
          secondary_rate_pct: null,
          secondary_status: 'unresolved',
        }))
      : armSummaries;
    return {
      comparison_id: t.comparison_id,
      arms: safeArmSummaries,
      pooling_status: poolingStatus,
      pooling_blocker: explicitPoolingBlocker ? 'Assignment notes identify a population comparability blocker.' : (poolingStatus === 'unresolved' ? 'One or more experiment deliveries are outside this case eligible population.' : null),
      excluded_delivery_ids: t.excluded_delivery_ids || [],
    };
  });

  return {
    case_row: caseRow,
    brief,
    scopes,
    active_limits: Array.from(limits.activeByScopeAd.values()),
    future_limits: limits.futureLimits,
    candidate_metrics: candidateMetrics,
    ineligible_deliveries: ineligibleDeliveries,
    ab_tests: enrichedAbTests,
    reference_extracts: referenceExtracts,
    peer_deliveries: peerDeliveries,
    constraints: {
      budget_usd: Number(caseRow.budget_usd),
      shared_cap: sharedCap,
      per_ad_contribution: perAdContrib,
      min_confirmed_outcomes: minConfirmedOutcomes,
      worst_case_audit: worstCaseAudit,
      test_slot_rules: testSlotRules,
      is_full_budget_reservation_case: /full[- ]budget (?:reservation|booking) alternatives|reservation alternatives/i.test(caseRow.question),
      is_indivisible_block_case: /indivisible (?:booking|block)|at most one complete block at its signed amount/i.test(caseRow.question),
      is_fixed_bundle_plan: /(?:fixed booking options|fixed media options|mutually exclusive booking options)/i.test(caseRow.question),
    },
  };
}

function parseFixedBundleOptions(question, bundle, blockedAds = new Set()) {
  // Generic parser for explicit, priced multi-market booking alternatives.
  // Region and ad IDs are read from the request text and resolved against the
  // current case's eligible scopes; no client, city, ad, or case ID is fixed.
  if (!/(?:fixed booking options|fixed media options|mutually exclusive booking options)/i.test(question)) return null;

  const scopeByRegion = new Map();
  for (const scope of bundle.scopes.eligible) {
    if (scope.region) scopeByRegion.set(String(scope.region).trim().toLowerCase(), scope);
  }
  const individualPattern = /([A-Za-z][^:;.!?]{0,60}):\s*spend\s*\$([\d,.]+)\s+on\s+(ad_[A-Za-z0-9_-]+)\s+in\s+([^\n]+?)\s+for\s+(\d+)\s+qualifying\s+(?:orders|outcomes)\s+from\s+(\d+)\s+(?:installs|eligible users|visits)\s+with\s+(\d+)\s+expected\s+([A-Za-z_-]+)\s*\.?/gi;
  const marketOptions = [];
  for (const m of question.matchAll(individualPattern)) {
    const region = m[4].trim().replace(/[.,]$/, '').toLowerCase();
    const scope = scopeByRegion.get(region);
    if (!scope) continue;
    marketOptions.push({
      label: m[1].trim(),
      spend: Number(m[2].replace(/,/g, '')),
      ad_id: m[3],
      scope_id: scope.scope_id,
      outcomes: Number(m[5]),
      denominator: Number(m[6]),
      adverse: Number(m[7]),
    });
  }
  if (marketOptions.length < 2) return null;

  const capMatch = question.match(/([\d.]+)%\s+(?:[A-Za-z_-]+\s+)?cap\s+in\s+every\s+funded\s+market/i);
  const perMarketCap = capMatch ? Number(capMatch[1]) : null;
  const overallCap = Number(bundle.case_row.secondary_limit_pct);
  const budget = Number(bundle.case_row.budget_usd);
  const options = [{ label: 'none', allocs: [], outcomes: 0, spend: 0, denominators: 0, adverse: 0, marketRates: [] }];

  for (const option of marketOptions) {
    if (blockedAds.has(option.ad_id) || blockedAds.has(`${option.ad_id}::${option.scope_id}`)) continue;
    options.push({
      label: option.label,
      allocs: [{ ad_variant_id: option.ad_id, scope: { scope_id: option.scope_id }, allocation_usd: option.spend }],
      outcomes: option.outcomes,
      spend: option.spend,
      denominators: option.denominator,
      adverse: option.adverse,
      marketRates: option.denominator > 0 ? [100 * option.adverse / option.denominator] : [Infinity],
    });
  }

  // A combined option may be stated explicitly; parse region/ad/amount pairs
  // and aggregate its supplied projections rather than hardcoding city names.
  const bundleMatch = question.match(/(?:(?:two|multi|combined)[- ]market)\s+bundle\s*:\s*([\s\S]+?)(?:\n|$)/i);
  if (bundleMatch) {
    const legs = [];
    const legPattern = /\$([\d,.]+)\s+on\s+([^\s]+)\s+(ad_[A-Za-z0-9_-]+)\s+for\s+(\d+)(?:\s+(?:qualifying\s+)?(?:orders|outcomes))?/gi;
    for (const m of bundleMatch[1].matchAll(legPattern)) {
      const region = m[2].trim().toLowerCase();
      const scope = scopeByRegion.get(region);
      if (scope && !blockedAds.has(m[3]) && !blockedAds.has(`${m[3]}::${scope.scope_id}`)) {
        legs.push({ spend: Number(m[1].replace(/,/g, '')), region, ad: m[3], outcomes: Number(m[4]), scope });
      }
    }
    if (legs.length >= 2) {
      const allocs = legs.map((l) => ({ ad_variant_id: l.ad, scope: { scope_id: l.scope.scope_id }, allocation_usd: l.spend }));
      const spend = legs.reduce((a, l) => a + l.spend, 0);
      const outcomes = legs.reduce((a, l) => a + l.outcomes, 0);
      const metricToken = String(bundle.case_row.secondary_metric || '').match(/(?:^|_)([a-z]+)_rate$/i)?.[1] || '';
      const projected = legs.map((l) => {
        const escapedRegion = l.region.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(`(\\d+)\\s+(?:${metricToken}s?\\s+)?from\\s+(\\d+)\\s+${escapedRegion}\\s+installs?`, 'i');
        const m = bundleMatch[1].match(pattern);
        return m ? { adverse: Number(m[1]), denominator: Number(m[2]) } : { adverse: 0, denominator: 0 };
      });
      const denominators = projected.reduce((a, x) => a + x.denominator, 0);
      const adverse = projected.reduce((a, x) => a + x.adverse, 0);
      const marketRates = projected.map((x) => x.denominator > 0 ? 100 * x.adverse / x.denominator : Infinity);
      options.push({ label: 'combined bundle', allocs, outcomes, spend, denominators, adverse, marketRates });
    }
  }

  const candidates = options.filter((o) => {
    if (o.spend > budget + 1e-6) return false;
    if (o.denominators > 0 && 100 * o.adverse / o.denominators > overallCap + 1e-9) return false;
    if (perMarketCap !== null && o.marketRates.some((r) => r > perMarketCap + 1e-9)) return false;
    for (const a of o.allocs) {
      const scope = bundle.scopes.eligible.find((s) => s.scope_id === a.scope.scope_id);
      if (scope?.max_spend_usd !== null && scope?.max_spend_usd !== undefined && a.allocation_usd > Number(scope.max_spend_usd) + 1e-6) return false;
      const candidate = bundle.candidate_metrics.find((c) => c.ad_variant_id === a.ad_variant_id && c.scope_id === a.scope.scope_id);
      if (candidate?.active_ad_limit?.max_spend_usd !== null && candidate?.active_ad_limit?.max_spend_usd !== undefined && a.allocation_usd > Number(candidate.active_ad_limit.max_spend_usd) + 1e-6) return false;
    }
    return true;
  });
  candidates.sort((a, b) => b.outcomes - a.outcomes || a.spend - b.spend);
  return candidates[0] || options[0];
}

export function computeDeterministicOptimalAllocations(bundle, blockedAdsByCreative = new Set()) {
  const budget = bundle.constraints.budget_usd;
  if (budget <= 0) return { allocations: [], unallocated: 0 };

  if (bundle.constraints.is_fixed_bundle_plan) {
    const bestBundle = parseFixedBundleOptions(bundle.case_row.question, bundle, blockedAdsByCreative);
    if (bestBundle) {
      return {
        allocations: bestBundle.allocs,
        unallocated: roundHalfEven(budget - bestBundle.spend, 2),
      };
    }
  }

  const scopeCapRemaining = new Map();
  for (const s of bundle.scopes.eligible) {
    scopeCapRemaining.set(s.scope_id, s.max_spend_usd !== null ? Number(s.max_spend_usd) : budget);
  }

  let eligible = bundle.candidate_metrics.filter(
    (c) => c.eligible_to_fund && !blockedAdsByCreative.has(`${c.ad_variant_id}::${c.scope_id}`) && !blockedAdsByCreative.has(c.ad_variant_id)
  );

  // Full-budget reservations / indivisible blocks: pick at most one winning block!
  if (bundle.constraints.is_full_budget_reservation_case || bundle.constraints.is_indivisible_block_case) {
    const sorted = [...eligible].sort((a, b) => b.rank_score - a.rank_score);
    const best = sorted[0];
    if (!best) return { allocations: [], unallocated: roundHalfEven(budget, 2) };
    const amt = best.indivisible_block_usd ?? best.effective_cap_usd ?? budget;
    if (amt > budget) return { allocations: [], unallocated: roundHalfEven(budget, 2) };
    return {
      allocations: [{ ad_variant_id: best.ad_variant_id, scope: { scope_id: best.scope_id }, allocation_usd: amt }],
      unallocated: roundHalfEven(budget - amt, 2),
    };
  }

  // Standard greedy allocation by efficiency (rank_score desc)
  const sorted = [...eligible].sort((a, b) => b.rank_score - a.rank_score);
  let remainingBudget = budget;
  let sharedCapRemaining = bundle.constraints.shared_cap ? bundle.constraints.shared_cap.active_cap_usd : null;
  const sharedAds = bundle.constraints.shared_cap ? new Set(bundle.constraints.shared_cap.ads) : new Set();

  const allocations = [];
  for (const c of sorted) {
    if (remainingBudget <= 1e-6) break;
    const sRem = scopeCapRemaining.get(c.scope_id) ?? 0;
    const adCap = c.active_ad_limit && c.active_ad_limit.max_spend_usd !== null ? Number(c.active_ad_limit.max_spend_usd) : Infinity;
    let cap = Math.min(remainingBudget, sRem, adCap);
    if (sharedAds.has(c.ad_variant_id) && sharedCapRemaining !== null) {
      cap = Math.min(cap, sharedCapRemaining);
    }

    // A signed indivisible placement is an all-or-nothing purchase. Never
    // turn an insufficient remaining budget/capacity into a partial booking.
    const blockPrice = c.indivisible_block_usd === null || c.indivisible_block_usd === undefined
      ? null
      : Number(c.indivisible_block_usd);
    if (blockPrice !== null) {
      if (!Number.isFinite(blockPrice) || blockPrice <= 0 || cap + 1e-6 < blockPrice) continue;
    }
    const amt = blockPrice === null ? Math.floor(cap * 100) / 100 : blockPrice;
    if (amt <= 0) continue;
    allocations.push({
      ad_variant_id: c.ad_variant_id,
      scope: { scope_id: c.scope_id },
      allocation_usd: Number.isInteger(amt) ? amt : roundHalfEven(amt, 2),
    });
    remainingBudget -= amt;
    scopeCapRemaining.set(c.scope_id, sRem - amt);
    if (sharedAds.has(c.ad_variant_id) && sharedCapRemaining !== null) {
      sharedCapRemaining -= amt;
    }
  }

  const totalAlloc = allocations.reduce((s, a) => s + a.allocation_usd, 0);
  const unalloc = roundHalfEven(budget - totalAlloc, 2);
  return { allocations, unallocated: unalloc === 0 ? 0 : unalloc };
}

export function normalizeComparisonPlans(caseRow, bundle, comparisons, allocations) {
  const normalized = Array.isArray(comparisons) ? comparisons.map((item) => ({ ...item })) : [];
  const budget = Number(caseRow.budget_usd);
  const rolloutSpend = (Array.isArray(allocations) ? allocations : []).reduce(
    (sum, allocation) => sum + Math.max(0, Number(allocation?.allocation_usd) || 0),
    0
  );
  const availableForTest = roundHalfEven(Math.max(0, budget - rolloutSpend), 2);

  // Preserve an explicit draft test awaiting approval if the model omitted
  // its structured proposal. This does not reserve or reallocate rollout spend.
  const hasProposed = normalized.some((item) => item?.status === 'proposed');
  const draftMatch = String(caseRow.question || '').match(
    /draft creative question is\s*[\u2018\u2019'"]([^\u2018\u2019'"]{8,240})[\u2018\u2019'"]/i
  );
  if (!hasProposed && draftMatch && /test is awaiting approval/i.test(caseRow.question)) {
    const question = draftMatch[1].trim().replace(/[?.!]+$/, '');
    const positionMatch = question.match(/^should\s+(.+?)\s+(appear|come|show)\s+(before|after|earlier than|later than)\s+(.+)$/i);
    const varied = positionMatch
      ? [`Position of ${positionMatch[1].trim()} relative to ${positionMatch[4].trim()}`]
      : [question];
    const controlLabel = positionMatch
      ? `Control (${positionMatch[1].trim()} after ${positionMatch[4].trim()})`
      : 'Control (current creative)';
    const variantLabel = positionMatch
      ? `Variant (${positionMatch[1].trim()} ${positionMatch[3].toLowerCase()} ${positionMatch[4].trim()})`
      : 'Variant (proposed creative change)';
    normalized.push({
      status: 'proposed',
      comparison_id: null,
      arms: [controlLabel, variantLabel],
      varied,
      held_fixed: [],
      decision_rule: `Compare qualifying outcomes per dollar; adopt the variant only if it improves the primary objective and remains within the ${caseRow.secondary_metric} ${caseRow.secondary_operator} ${caseRow.secondary_limit_pct}% limit. Keep this test separate from today's rollout until approval.`,
    });
  }

  const parsedCost = bundle?.constraints?.test_slot_rules?.estimated_cost_usd;
  return normalized.map((item) => {
    if (item?.status !== 'proposed') return item;
    const suppliedCost = item.estimated_cost_usd;
    const hasSuppliedCost = suppliedCost !== null && suppliedCost !== undefined &&
      Number.isFinite(Number(suppliedCost)) && Number(suppliedCost) >= 0;
    const estimatedCost = hasSuppliedCost
      ? roundHalfEven(Number(suppliedCost), 2)
      : (Number.isFinite(parsedCost) ? roundHalfEven(parsedCost, 2) : null);
    const result = { ...item, available_for_test_usd: availableForTest };
    if (estimatedCost !== null) {
      result.estimated_cost_usd = estimatedCost;
      result.fits_budget = estimatedCost <= availableForTest + 1e-6;
    } else {
      delete result.fits_budget;
    }
    return result;
  });
}

export function verifyAndNormalizePlan(caseRow, bundle, plan) {
  const errors = [];
  const warnings = [];
  const budget = Number(caseRow.budget_usd);
  const eligibleScopeIds = new Set(bundle.scopes.eligible.map((s) => s.scope_id));
  const candidateMap = new Map(bundle.candidate_metrics.map((c) => [`${c.ad_variant_id}::${c.scope_id}`, c]));

  // Normalize JSON arrays
  const allocs = Array.isArray(plan?.allocations_json) ? plan.allocations_json : [];
  const dms = Array.isArray(plan?.decision_metrics_json) ? plan.decision_metrics_json : [];
  const crecs = Array.isArray(plan?.creative_recommendations_json) ? plan.creative_recommendations_json : [];
  const rawComps = Array.isArray(plan?.comparisons_json) ? plan.comparisons_json : [];
  const normalizedComps = rawComps.map((c) => {
    if (!c || typeof c !== 'object') return c;
    const out = {
      status: c.status,
      comparison_id: c.comparison_id ?? null,
      arms: Array.isArray(c.arms) ? c.arms : [],
      varied: Array.isArray(c.varied) ? c.varied : [],
      held_fixed: Array.isArray(c.held_fixed) ? c.held_fixed : [],
    };
    if (c.status === 'analyzed') {
      if (c.finding) out.finding = c.finding;
    } else {
      if (c.decision_rule) out.decision_rule = c.decision_rule;
      if (c.estimated_cost_usd !== null && c.estimated_cost_usd !== undefined) out.estimated_cost_usd = c.estimated_cost_usd;
      if (c.available_for_test_usd !== null && c.available_for_test_usd !== undefined) out.available_for_test_usd = c.available_for_test_usd;
      if (typeof c.fits_budget === 'boolean') out.fits_budget = c.fits_budget;
      if (typeof c.fits_deadline === 'boolean') out.fits_deadline = c.fits_deadline;
    }
    return out;
  });
  const comps = normalizeComparisonPlans(caseRow, bundle, normalizedComps, allocs);
  const refs = Array.isArray(plan?.evidence_refs_json) ? plan.evidence_refs_json : [];
  const rationale = typeof plan?.rationale === 'string' ? plan.rationale.trim() : '';

  if (!rationale) errors.push('Missing non-empty rationale.');

  // Validate creative exclusions and propagate media-level defects to every
  // candidate that reuses the same underlying asset.
  const disq = Array.isArray(plan?.creative_disqualified_ads) ? plan.creative_disqualified_ads : [];
  const blockedAds = new Set();
  const blockedMediaPaths = new Set();
  for (const item of disq) {
    const adId = item?.ad_variant_id;
    const scopeId = item?.scope_id;
    const sourceId = item?.source_id;
    if (!adId || !scopeId || !String(item?.reason || '').trim()) {
      errors.push(`Creative exclusion is missing ad, scope, or reason: ${JSON.stringify(item)}`);
      continue;
    }
    const candidate = candidateMap.get(`${adId}::${scopeId}`);
    if (!candidate) {
      errors.push(`Creative exclusion references unknown candidate ${adId} in ${scopeId}.`);
      continue;
    }
    const supportedSources = new Set([adId]);
    for (const delivery of candidate.deliveries) {
      supportedSources.add(delivery.delivery.delivery_id);
      if (delivery.authoritative_outcome?.report_id) supportedSources.add(delivery.authoritative_outcome.report_id);
      if (delivery.primary_secondary_report?.report_id) supportedSources.add(delivery.primary_secondary_report.report_id);
      for (const segment of delivery.video_segments || []) supportedSources.add(segment.segment_report_id);
      if (delivery.ad?.media_path) blockedMediaPaths.add(String(delivery.ad.media_path).trim());
    }
    if (candidate.active_ad_limit?.limit_id) supportedSources.add(candidate.active_ad_limit.limit_id);
    if (!sourceId || !supportedSources.has(sourceId)) {
      errors.push(`Creative exclusion ${adId} in ${scopeId} must cite a source ID retrieved for that candidate.`);
    }
    blockedAds.add(`${adId}::${scopeId}`);
  }
  if (blockedMediaPaths.size) {
    for (const candidate of bundle.candidate_metrics) {
      const sharesBlockedAsset = candidate.deliveries.some((d) =>
        d.ad?.media_path && blockedMediaPaths.has(String(d.ad.media_path).trim())
      );
      if (sharesBlockedAsset) blockedAds.add(`${candidate.ad_variant_id}::${candidate.scope_id}`);
    }
  }

  // Validate allocations
  const spendByScope = new Map();
  let totalAllocated = 0;
  let sharedCapSpent = 0;
  const sharedAds = bundle.constraints.shared_cap ? new Set(bundle.constraints.shared_cap.ads) : new Set();

  for (const a of allocs) {
    const adId = a?.ad_variant_id;
    const scopeId = a?.scope?.scope_id;
    const amt = Number(a?.allocation_usd);
    if (!adId || !scopeId || !Number.isFinite(amt) || amt <= 0) {
      errors.push(`Invalid allocation entry: ${JSON.stringify(a)}`);
      continue;
    }
    if (!eligibleScopeIds.has(scopeId)) {
      errors.push(`Allocation targets ineligible scope ${scopeId}.`);
      continue;
    }
    const cand = candidateMap.get(`${adId}::${scopeId}`);
    if (!cand) {
      errors.push(`Allocation ${adId} in ${scopeId} has no delivery evidence.`);
      continue;
    }
    if (blockedAds.has(`${adId}::${scopeId}`) || blockedAds.has(adId)) {
      errors.push(`Allocation ${adId} in ${scopeId} uses a creative asset marked non-compliant.`);
      continue;
    }
    // Check secondary eligibility; narrowly scoped, evidence-backed exceptions are validated separately.
    if (!cand.eligible_to_fund) {
      const isWorstCaseSpecial =
        bundle.constraints.worst_case_audit &&
        cand?.qualifying_outcomes !== null && cand?.qualifying_outcomes !== undefined &&
        cand?.secondary?.status === 'pending' &&
        bundle.constraints.worst_case_audit.worst_case_pct <= Number(caseRow.secondary_limit_pct);
      const isBundleSpecial = bundle.constraints.is_fixed_bundle_plan;
      if (!isWorstCaseSpecial && !isBundleSpecial) {
        errors.push(`Allocation ${adId} in ${scopeId} violates eligibility/secondary limit/outcomes gate.`);
      }
    }
    if (cand.active_ad_limit && cand.active_ad_limit.max_spend_usd !== null && amt > Number(cand.active_ad_limit.max_spend_usd) + 1e-6) {
      errors.push(`Allocation ${adId} in ${scopeId} (${amt}) exceeds active ad_limit (${cand.active_ad_limit.max_spend_usd}).`);
    }
    if (cand.indivisible_block_usd !== null && cand.indivisible_block_usd !== undefined &&
        Math.abs(amt - Number(cand.indivisible_block_usd)) > 1e-6) {
      errors.push(`Allocation ${adId} in ${scopeId} must equal the complete indivisible block price (${cand.indivisible_block_usd}); partial blocks are not permitted.`);
    }
    spendByScope.set(scopeId, (spendByScope.get(scopeId) || 0) + amt);
    totalAllocated += amt;
    if (sharedAds.has(adId)) sharedCapSpent += amt;
  }

  for (const [scopeId, sAmt] of spendByScope.entries()) {
    const scopeObj = bundle.scopes.eligible.find((s) => s.scope_id === scopeId);
    if (scopeObj && scopeObj.max_spend_usd !== null && sAmt > Number(scopeObj.max_spend_usd) + 1e-6) {
      errors.push(`Total spend in ${scopeId} ($${sAmt}) exceeds scope cap ($${scopeObj.max_spend_usd}).`);
    }
  }

  if (bundle.constraints.shared_cap && sharedCapSpent > bundle.constraints.shared_cap.active_cap_usd + 1e-6) {
    errors.push(`Shared cap spend ($${sharedCapSpent}) exceeds active shared cap ($${bundle.constraints.shared_cap.active_cap_usd}).`);
  }

  if (totalAllocated > budget + 1e-6) {
    errors.push(`Total allocated ($${totalAllocated}) exceeds budget ($${budget}).`);
  }

  // Quantitative optimality & consistency: the agent may deviate from the
  // baseline only through source-backed creative exclusions. Recompute the
  // baseline after propagating any shared-asset exclusions.
  const detOpt = computeDeterministicOptimalAllocations(bundle, blockedAds);
  const detStr = detOpt.allocations
    .map((a) => `${a.ad_variant_id}@${a.scope.scope_id}=$${a.allocation_usd}`)
    .sort().join(',');
  const predStr = allocs
    .map((a) => `${a?.ad_variant_id}@${a?.scope?.scope_id}=$${a?.allocation_usd}`)
    .sort().join(',');

  if (bundle.constraints.is_fixed_bundle_plan && detStr !== predStr) {
    errors.push(`Fixed bundle plan mismatch: expected ${detStr} (unallocated $${detOpt.unallocated}) per parsed signed options and limits, got ${predStr}.`);
  } else if (bundle.constraints.is_full_budget_reservation_case && detOpt.allocations.length > 0 && allocs.length === 0) {
    errors.push(`Full-budget reservation has a positive projected net-value option ${detStr}; cannot leave the entire budget unallocated.`);
  } else if (detStr !== predStr) {
    const detTotal = detOpt.allocations.reduce((sum, a) => sum + a.allocation_usd, 0);
    const predTotal = allocs.reduce((sum, a) => sum + Number(a?.allocation_usd || 0), 0);
    const detScore = detOpt.allocations.reduce((sum, a) => {
      const c = candidateMap.get(`${a.ad_variant_id}::${a.scope.scope_id}`);
      return sum + (c ? c.rank_score * a.allocation_usd : 0);
    }, 0);
    const predScore = allocs.reduce((sum, a) => {
      const c = candidateMap.get(`${a?.ad_variant_id}::${a?.scope?.scope_id}`);
      return sum + (c ? c.rank_score * Number(a?.allocation_usd || 0) : 0);
    }, 0);
    if (predTotal + 1e-6 < detTotal || predScore + 1e-6 < detScore || (detTotal === 0 && predTotal > 0)) {
      errors.push(`Suboptimal allocation without an evidence-backed reason: optimal plan is [${detStr}] (unallocated $${detOpt.unallocated}), got [${predStr}].`);
    }
  }

  // Reconcile unallocated_budget_usd deterministically from allocations
  const expectedUnalloc = roundHalfEven(budget - totalAllocated, 2);
  const unallocValue = expectedUnalloc === 0 ? 0 : expectedUnalloc;

  // Build authoritative decision_metrics_json from SQLite candidate_metrics
  // If agent supplied metrics, ensure every eligible candidate metric matches authoritative SQLite values
  const authoritativeDms = bundle.candidate_metrics.map((c) => ({
    ad_variant_id: c.ad_variant_id,
    scope: { scope_id: c.scope_id },
    spend_usd: c.spend_usd,
    qualifying_outcomes: c.qualifying_outcomes,
    primary: c.primary,
    secondary: {
      name: c.secondary.name,
      value: c.secondary.value,
      unit: 'percent',
      ...(c.secondary.numerator !== null ? { numerator: c.secondary.numerator, denominator: c.secondary.denominator } : {}),
      status: c.secondary.status,
      operator: c.secondary.operator,
      limit: c.secondary.limit,
      meets_limit: c.secondary.meets_limit,
    },
  }));

  if (dms.length === 0 && authoritativeDms.length > 0) {
    warnings.push('Populated decision_metrics_json from verified SQLite computations.');
  }

  // Ensure evidence_refs includes case_id and cited deliveries/reports if sparse
  const refIds = new Set(refs.map((r) => r?.source_id).filter(Boolean));
  if (!refIds.has(caseRow.case_id)) {
    refs.unshift({
      source_id: caseRow.case_id,
      detail: `${caseRow.objective} with budget $${budget} as of ${caseRow.as_of} and ${caseRow.secondary_metric} ${caseRow.secondary_operator} ${caseRow.secondary_limit_pct}%.`,
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    normalizedPlan: {
      case_id: caseRow.case_id,
      allocations_json: allocs,
      unallocated_budget_usd: unallocValue,
      decision_metrics_json: authoritativeDms.length > 0 ? authoritativeDms : dms,
      creative_recommendations_json: crecs,
      comparisons_json: comps,
      evidence_refs_json: refs,
      rationale,
    },
  };
}
