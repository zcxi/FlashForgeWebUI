/** @fileoverview Regression tests for printer evidence used to confirm print commands. */

import { describe, expect, it } from '@jest/globals';
import {
  canRequestJobCommand,
  evaluateJobCommand,
  type JobObservation,
} from '../static/features/job-command-verification.js';

const printing: JobObservation = {
  contextId: 'printer-a',
  printerState: 'Printing',
  fileName: 'part.3mf',
  observedAt: 100,
};

describe('job command verification', () => {
  it('waits for newer telemetry from the selected printer', () => {
    expect(
      evaluateJobCommand(
        'pause',
        printing,
        { ...printing, printerState: 'Paused', observedAt: 130 },
        150
      )
    ).toBe('waiting');
    expect(
      evaluateJobCommand(
        'pause',
        printing,
        { ...printing, printerState: 'Paused', contextId: 'printer-b', observedAt: 170 },
        150
      )
    ).toBe('waiting');
    expect(
      evaluateJobCommand(
        'pause',
        printing,
        { ...printing, printerState: 'Pausing', observedAt: 170 },
        150
      )
    ).toBe('waiting');
    expect(
      evaluateJobCommand(
        'pause',
        printing,
        { ...printing, printerState: 'Paused', observedAt: 170 },
        150
      )
    ).toBe('confirmed');
  });

  it('confirms resume only when the observed job is printing again', () => {
    const paused = { ...printing, printerState: 'Paused' };
    expect(
      evaluateJobCommand(
        'resume',
        paused,
        { ...printing, printerState: 'Heating', observedAt: 170 },
        150
      )
    ).toBe('waiting');
    expect(
      evaluateJobCommand(
        'resume',
        paused,
        { ...printing, fileName: 'different.3mf', observedAt: 170 },
        150
      )
    ).toBe('unconfirmed');
    expect(evaluateJobCommand('resume', paused, { ...printing, observedAt: 170 }, 150)).toBe(
      'confirmed'
    );
  });

  it('distinguishes canceling, stopped, and normal completion', () => {
    expect(
      evaluateJobCommand(
        'cancel',
        printing,
        { ...printing, printerState: 'Canceling', observedAt: 170 },
        150
      )
    ).toBe('waiting');
    expect(
      evaluateJobCommand(
        'cancel',
        printing,
        { ...printing, printerState: 'Completed', observedAt: 170 },
        150
      )
    ).toBe('unconfirmed');
    expect(
      evaluateJobCommand(
        'cancel',
        printing,
        { ...printing, printerState: 'Cancelled', observedAt: 170 },
        150
      )
    ).toBe('confirmed');
    expect(
      evaluateJobCommand(
        'cancel',
        printing,
        { ...printing, printerState: 'Ready', fileName: null, observedAt: 170 },
        150
      )
    ).toBe('confirmed');
  });

  it('disables commands during transitions or uncertain states', () => {
    expect(canRequestJobCommand('pause', 'Pausing')).toBe(false);
    expect(canRequestJobCommand('resume', 'Unknown')).toBe(false);
    expect(canRequestJobCommand('cancel', 'Canceling')).toBe(false);
    expect(canRequestJobCommand('cancel', 'Loading')).toBe(false);
  });
});
