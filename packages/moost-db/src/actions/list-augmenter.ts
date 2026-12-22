import { selfOrAncestor } from "@atscript/db";
import { planStrip, stripRows, type TRowShape } from "../row-strip";
import type { TDbActionEnvelope } from "./discover";
import { exceedsFields, projectRow, requiredFieldsOf, splitPaths } from "./rows-by-id";
import { judgeRowsWhere, useVerdictReason, type TDisabledFn } from "./verdict";

export type AugmentedRow<TRow extends Record<string, unknown>> = TRow & {
  $actions?: string[];
  /** Action name → reason, for actions disabled on this row WITH a reason. Absent when none. */
  $disabledReasons?: Record<string, string>;
};

export interface AugmentArgs<TRow extends Record<string, unknown> = Record<string, unknown>> {
  envelopes: readonly TDbActionEnvelope[];
  rows: TRow[];
  /** `null` = caller asked for all fields (no field stripping). */
  resolvedProjection: string[] | null;
  /**
   * Action name → per-row mask (parallel to `rows`), `true` where the row is
   * outside the action's row scope: the action is neither listed nor given
   * a `$disabledReasons` entry there.
   */
  outOfScope?: ReadonlyMap<string, readonly boolean[]>;
  /**
   * The columns an action's gate loads: a `disabled` predicate is judged on
   * rows narrowed to them, exactly as at execution time (rows already within
   * them are passed as-is). Omitted: judged on the rows as read.
   */
  gateFields?: (envelope: TDbActionEnvelope) => ReadonlySet<string>;
  /** The shape of the rows' nested objects. Omitted: no required field is an object the caller asked a part of. */
  shape?: TRowShape;
}

/** A row-level action envelope with its server-internal `disabled` / `requiredFields`. */
export interface TActionCandidate {
  envelope: TDbActionEnvelope;
  disabledFn?: TDisabledFn;
  requiredFields: readonly string[];
}

const candidateCache = new WeakMap<TDbActionEnvelope, TActionCandidate | null>();

/** WHY: envelopes are immutable post-discovery, so derived `Candidate` shape is cached for the envelope's lifetime; `null` sentinel pins table-level skip. */
export function getCandidate(e: TDbActionEnvelope): TActionCandidate | null {
  const cached = candidateCache.get(e);
  if (cached !== undefined) return cached;
  if (e.info.level !== "row" && e.info.level !== "rows") {
    candidateCache.set(e, null);
    return null;
  }
  const raw = e.raw as { disabled?: unknown };
  const disabledFn = typeof raw.disabled === "function" ? (raw.disabled as TDisabledFn) : undefined;
  const c: TActionCandidate = { envelope: e, disabledFn, requiredFields: requiredFieldsOf(e.raw) };
  candidateCache.set(e, c);
  return c;
}

function collectCandidates(envelopes: readonly TDbActionEnvelope[]): TActionCandidate[] {
  const out: TActionCandidate[] = [];
  for (const e of envelopes) {
    const c = getCandidate(e);
    if (c !== null) out.push(c);
  }
  return out;
}

/**
 * What a read of `projected` lacks of `field`: nothing when it or an ancestor
 * is projected, its other columns when some of it is, else the field itself.
 */
export function unprojectedOf(
  field: string,
  projected: ReadonlySet<string>,
  shape: TRowShape | undefined,
): readonly string[] {
  if (selfOrAncestor(field, projected) !== undefined) return [];
  if (!shape) return [field];
  const prefix = `${field}.`;
  for (const path of projected) {
    if (!path.startsWith(prefix)) continue;
    const columns = shape.columnsBelow(field);
    const parts = columns.length > 0 ? columns : shape.leavesBelow(field);
    return parts.flatMap((part) => unprojectedOf(part, projected, shape));
  }
  return [field];
}

/** The columns read only for the candidates' `requiredFields`. */
function stripFieldsOf(
  candidates: readonly TActionCandidate[],
  resolvedProjection: readonly string[],
  shape: TRowShape | undefined,
): string[] {
  const projected = new Set(resolvedProjection);
  const strip = new Set<string>();
  for (const c of candidates) {
    for (const f of c.requiredFields) {
      for (const path of unprojectedOf(f, projected, shape)) strip.add(path);
    }
  }
  return [...strip];
}

/**
 * Sets `$actions` on every row (plus `$disabledReasons` on rows where a
 * predicate returned a reason string) and strips the columns fetched only for an
 * action's `requiredFields`, nested ones by path — IN PLACE in `rows` (see
 * `stripRows`); returns the same array, typed as augmented.
 */
export function augmentRowsWithActions<
  TRow extends Record<string, unknown> = Record<string, unknown>,
>(args: AugmentArgs<TRow>): AugmentedRow<TRow>[] {
  const { envelopes, rows, resolvedProjection, outOfScope, gateFields, shape } = args;

  const candidates = collectCandidates(envelopes);
  if (candidates.length === 0 || rows.length === 0) {
    return rows as AugmentedRow<TRow>[];
  }

  const masks = outOfScope && candidates.map((c) => outOfScope.get(c.envelope.info.name));

  const verdicts = candidates.map((c, j) => {
    if (!c.disabledFn) return undefined;
    const mask = masks?.[j];
    return judgeRowsWhere(
      c.envelope.info.name,
      c.disabledFn,
      rows,
      (_row, i) => !mask?.[i],
      (kept) => {
        // Judged on the columns its gate loads; rows already within them go as-is.
        const fields = gateFields?.(c.envelope);
        if (!fields || !kept.some((row) => exceedsFields(row, fields))) return kept;
        const paths = splitPaths(fields);
        return kept.map((row) => projectRow(row, paths));
      },
    );
  });

  const reasonOf = useVerdictReason();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const names: string[] = [];
    let reasons: Record<string, string> | undefined;
    for (let j = 0; j < candidates.length; j++) {
      if (masks?.[j]?.[i]) continue;
      const name = candidates[j].envelope.info.name;
      const verdict = verdicts[j]?.[i];
      if (!verdict) {
        names.push(name);
        continue;
      }
      const reason = reasonOf(verdict);
      if (reason !== undefined) (reasons ??= {})[name] = reason;
    }
    (row as Record<string, unknown>).$actions = names;
    if (reasons) (row as Record<string, unknown>).$disabledReasons = reasons;
  }

  if (resolvedProjection !== null) {
    const strip = stripFieldsOf(candidates, resolvedProjection, shape);
    stripRows(rows, planStrip(strip, resolvedProjection, shape));
  }

  return rows as AugmentedRow<TRow>[];
}
