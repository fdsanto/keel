import type {
  ChangeEvent,
  ChangeType,
  RankedSuspect,
  SymptomEvent,
} from "@/lib/adapters/types";

export const DEFAULT_CORRELATION_WINDOW_MINUTES = 60;
export const DEFAULT_TEMPORAL_HALF_LIFE_MINUTES = 20;
export const DEFAULT_BLAST_RADIUS_TIE_WINDOW = 10;

export const SERVICE_MATCH_POINTS = 40;
export const EXACT_TENANT_MATCH_POINTS = 35;
export const GLOBAL_CHANGE_TENANT_POINTS = 15;
export const MAX_TEMPORAL_PROXIMITY_POINTS = 25;

/**
 * Lower number = narrower blast radius (preferred when reversible suspects
 * score within 10 points of each other).
 */
export const BLAST_RADIUS_PRIORITY: Record<ChangeType, number> = {
  feature_flag: 1,
  tenant_setting: 1,
  code_merge: 2,
  deployment: 3,
  infra: 4,
};

export interface RankOptions {
  /** Correlation lookback window in minutes (default: 60). */
  windowMinutes?: number;
  /** Half-life in minutes for exponential temporal decay (default: 20). */
  temporalHalfLifeMinutes?: number;
  /** Score delta within which narrower reversible changes win (default: 10). */
  blastRadiusTieWindow?: number;
}

interface ScoredCandidate {
  change: ChangeEvent;
  score: number;
  minutesBefore: number;
  blastRadiusRank: number;
  reasons: string[];
}

function computeTemporalScore(
  minutesBefore: number,
  halfLifeMinutes: number
): number {
  const lambda = Math.LN2 / halfLifeMinutes;
  const raw = MAX_TEMPORAL_PROXIMITY_POINTS * Math.exp(-lambda * minutesBefore);
  return Math.max(0, Math.min(MAX_TEMPORAL_PROXIMITY_POINTS, Math.round(raw)));
}

function compareByRawStrength(a: ScoredCandidate, b: ScoredCandidate): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.change.reversible !== b.change.reversible) {
    return a.change.reversible ? -1 : 1;
  }
  if (a.blastRadiusRank !== b.blastRadiusRank) {
    return a.blastRadiusRank - b.blastRadiusRank;
  }
  if (a.minutesBefore !== b.minutesBefore) {
    return a.minutesBefore - b.minutesBefore;
  }
  return a.change.id.localeCompare(b.change.id);
}

function compareWithinTieBand(a: ScoredCandidate, b: ScoredCandidate): number {
  if (a.blastRadiusRank !== b.blastRadiusRank) {
    return a.blastRadiusRank - b.blastRadiusRank;
  }
  if (b.score !== a.score) return b.score - a.score;
  if (a.minutesBefore !== b.minutesBefore) {
    return a.minutesBefore - b.minutesBefore;
  }
  return a.change.id.localeCompare(b.change.id);
}

/**
 * Scores and ranks candidate ChangeEvents against a SymptomEvent.
 *
 * Guarantees:
 * - Hard environment isolation: changes from other environments are always discarded.
 * - Lookback window: only changes occurring in [symptom.timestamp - windowMinutes, symptom.timestamp] are considered.
 * - Deterministic & permutation-invariant blast-radius tie-breaking for reversible suspects within 10 points.
 */
export function rankSuspects(
  symptom: SymptomEvent,
  candidates: readonly ChangeEvent[],
  options: RankOptions = {}
): RankedSuspect[] {
  const windowMinutes =
    options.windowMinutes ?? DEFAULT_CORRELATION_WINDOW_MINUTES;
  const halfLifeMinutes =
    options.temporalHalfLifeMinutes ?? DEFAULT_TEMPORAL_HALF_LIFE_MINUTES;
  const tieWindow =
    options.blastRadiusTieWindow ?? DEFAULT_BLAST_RADIUS_TIE_WINDOW;

  const symptomTimeMs = Date.parse(symptom.timestamp);
  if (Number.isNaN(symptomTimeMs)) {
    return [];
  }

  const scored: ScoredCandidate[] = [];

  for (const change of candidates) {
    // Architectural Rule 4: Hard Environment Isolation
    if (change.environmentId !== symptom.environmentId) {
      continue;
    }

    const changeTimeMs = Date.parse(change.timestamp);
    if (Number.isNaN(changeTimeMs)) {
      continue;
    }

    const minutesBefore = (symptomTimeMs - changeTimeMs) / 60_000;
    if (minutesBefore < 0 || minutesBefore > windowMinutes) {
      continue;
    }

    let score = 0;
    const reasons: string[] = [];

    // 1. Service Match (+40)
    if (change.service.length > 0 && change.service === symptom.service) {
      score += SERVICE_MATCH_POINTS;
      reasons.push(`Service match (+${SERVICE_MATCH_POINTS}): ${change.service}`);
    }

    // 2. Tenant Overlap (+35 exact match, +15 global change)
    if (
      symptom.tenantId !== null &&
      change.tenantId !== null &&
      change.tenantId === symptom.tenantId
    ) {
      score += EXACT_TENANT_MATCH_POINTS;
      reasons.push(
        `Exact tenant match (+${EXACT_TENANT_MATCH_POINTS}): ${change.tenantId}`
      );
    } else if (change.tenantId === null) {
      score += GLOBAL_CHANGE_TENANT_POINTS;
      reasons.push(`Global change scope (+${GLOBAL_CHANGE_TENANT_POINTS})`);
    }

    // 3. Temporal Proximity (exponential decay up to +25)
    const temporalPoints = computeTemporalScore(minutesBefore, halfLifeMinutes);
    if (temporalPoints > 0) {
      score += temporalPoints;
      const roundedMins = Math.round(minutesBefore * 10) / 10;
      reasons.push(
        `Temporal proximity (+${temporalPoints}): ${roundedMins}m before symptom`
      );
    }

    score = Math.max(0, Math.min(100, score));

    scored.push({
      change,
      score,
      minutesBefore,
      blastRadiusRank: BLAST_RADIUS_PRIORITY[change.changeType],
      reasons,
    });
  }

  if (scored.length === 0) {
    return [];
  }

  // Canonical initial sort guarantees permutation-invariant output.
  const remaining = [...scored].sort(compareByRawStrength);
  const ranked: RankedSuspect[] = [];

  while (remaining.length > 0) {
    const leader = remaining[0]!;
    let chosenIndex = 0;

    // Blast-Radius Tie-Breaker: among reversible suspects within `tieWindow`
    // points of the current reversible leader, prefer narrower blast radius.
    if (leader.change.reversible) {
      const minBandScore = leader.score - tieWindow;
      let bestCandidate = leader;
      let bestIdx = 0;

      for (let i = 1; i < remaining.length; i++) {
        const candidate = remaining[i]!;
        if (candidate.score < minBandScore) {
          // Since `remaining` is sorted by score descending, no later item can qualify.
          break;
        }
        if (!candidate.change.reversible) {
          continue;
        }
        if (compareWithinTieBand(candidate, bestCandidate) < 0) {
          bestCandidate = candidate;
          bestIdx = i;
        }
      }

      chosenIndex = bestIdx;
      if (bestIdx !== 0) {
        bestCandidate.reasons.push(
          `Blast-radius tie-breaker: prioritized ${bestCandidate.change.changeType} over ${leader.change.changeType} (within ${tieWindow} pts)`
        );
      }
    }

    const [chosen] = remaining.splice(chosenIndex, 1);
    if (chosen) {
      ranked.push({
        changeEventId: chosen.change.id,
        score: chosen.score,
        reasons: chosen.reasons,
      });
    }
  }

  return ranked;
}
