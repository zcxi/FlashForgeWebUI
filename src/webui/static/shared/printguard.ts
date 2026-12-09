/** @fileoverview Read-only PrintGuard worker status exposed to the camera panel. */

export interface PrintGuardStop {
  at: number;
  state: 'requested' | 'accepted' | 'confirmed' | 'unconfirmed';
  job?: string;
  evidenceId?: string;
}

export type PrintGuardStatus =
  | { available: false }
  | {
      available: true;
      state: string;
      action?: 'cancel' | 'alert';
      threshold?: number;
      score?: number;
      sampledAt?: number;
      lastStop?: PrintGuardStop;
    };
