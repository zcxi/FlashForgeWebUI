/** @fileoverview Supported Creator 5 in-print adjustments and their input limits. */

export const PRINT_SPEED_RANGE = { min: 50, max: 150 } as const;
export const Z_OFFSET_RANGE = { min: -1, max: 1 } as const;

export type PrintAdjustment =
  | { kind: 'speed'; value: number }
  | { kind: 'z-offset'; value: number }
  | { kind: 'reset-z-offset' };

export function readPrintAdjustment(input: unknown): PrintAdjustment | null {
  if (typeof input !== 'object' || input === null) return null;
  const { kind, value } = input as { kind?: unknown; value?: unknown };
  if (kind === 'reset-z-offset' && value === undefined) return { kind };
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (
    kind === 'speed' &&
    Number.isInteger(value) &&
    value >= PRINT_SPEED_RANGE.min &&
    value <= PRINT_SPEED_RANGE.max
  ) {
    return { kind, value };
  }
  if (
    kind === 'z-offset' &&
    Math.round(value * 100) / 100 === value &&
    value >= Z_OFFSET_RANGE.min &&
    value <= Z_OFFSET_RANGE.max
  ) {
    return { kind, value };
  }
  return null;
}
