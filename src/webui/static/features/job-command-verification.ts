/** @fileoverview Evaluates print commands against a newer observation from the same printer. */

export type JobCommand = 'pause' | 'resume' | 'cancel';

export interface JobObservation {
  readonly contextId: string;
  readonly printerState: string;
  readonly fileName: string | null;
  readonly observedAt: number;
  readonly elapsedSeconds?: number;
}

export function canRequestJobCommand(command: JobCommand, printerState: string): boolean {
  switch (command) {
    case 'pause':
      return printerState === 'Printing';
    case 'resume':
      return printerState === 'Paused';
    case 'cancel':
      return ['Printing', 'Paused', 'Heating', 'Calibrating'].includes(printerState);
  }
}

export function evaluateJobCommand(
  command: JobCommand,
  before: JobObservation,
  after: JobObservation,
  requestedAt: number
): 'waiting' | 'confirmed' | 'unconfirmed' {
  if (
    before.contextId !== after.contextId ||
    after.observedAt <= Math.max(before.observedAt, requestedAt)
  ) {
    return 'waiting';
  }
  if (before.fileName && after.fileName && before.fileName !== after.fileName) {
    return 'unconfirmed';
  }

  const confirmed =
    (command === 'pause' && after.printerState === 'Paused') ||
    (command === 'resume' && after.printerState === 'Printing') ||
    (command === 'cancel' &&
      (after.printerState === 'Cancelled' || after.printerState === 'Ready'));
  if (confirmed) {
    if (command !== 'cancel') {
      if (before.fileName && !after.fileName) return 'waiting';
      if (
        before.elapsedSeconds !== undefined &&
        after.elapsedSeconds !== undefined &&
        after.elapsedSeconds + 2 < before.elapsedSeconds
      )
        return 'unconfirmed';
    }
    return 'confirmed';
  }

  return ['Ready', 'Completed', 'Cancelled', 'Error'].includes(after.printerState)
    ? 'unconfirmed'
    : 'waiting';
}
