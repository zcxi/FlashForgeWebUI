/** @fileoverview PrintGuard worker status and evidence exposed to the dashboard. */

export interface PrintGuardStop {
  at: number;
  state: 'requested' | 'accepted' | 'confirmed' | 'unconfirmed' | 'blocked';
  job?: string;
  evidenceId?: string;
}

export interface PrintGuardAlert {
  at: number;
  score?: number;
  job?: string;
  evidenceId?: string;
}

export interface PrintGuardSample {
  score: number;
  sampledAt: number;
}

export type PrintGuardAction = 'cancel' | 'alert';

export type PrintGuardStatus =
  | { available: false }
  | {
      available: true;
      state: string;
      action?: PrintGuardAction;
      canChangeAutoStop?: boolean;
      canArm?: boolean;
      armingPending?: boolean;
      runId?: string;
      threshold?: number;
      score?: number;
      sampledAt?: number;
      recentScores?: PrintGuardSample[];
      lastAlert?: PrintGuardAlert;
      lastStop?: PrintGuardStop;
    };
