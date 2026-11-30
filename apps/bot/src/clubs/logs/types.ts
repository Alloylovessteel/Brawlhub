/** Stored, guild-scoped club log configuration and derived event views. */

import type { ClubLogPeriod } from '../types';

export interface ClubLogConfig {
  readonly id: string;
  readonly guildId: string;
  readonly clubId: string;
  readonly clubTag: string;
  readonly clubName: string;
  readonly channelId: string;
  /** Trophy periods this subscription posts; legacy rows without a row default to `today`. */
  readonly periods: readonly ClubLogPeriod[];
}

/** Internal row carrying the subscription creation timestamp. */
export interface ClubLogRow extends ClubLogConfig {
  readonly createdAt: string;
}

export type ClubLogEventKind = 'membership' | 'role' | 'capacity';

/** Stored capacity state carried by a capacity-change event. */
export interface ClubLogCapacityState {
  readonly memberCount: number;
  readonly isFull: boolean;
}

export interface ClubLogEvent {
  readonly kind: ClubLogEventKind;
  readonly id: string;
  readonly clubId: string;
  readonly playerTag: string | null;
  readonly playerName: string | null;
  readonly description: string;
  readonly detectedAt: string;
  /** Present only for capacity events, so renders show state instead of event counts. */
  readonly capacity?: ClubLogCapacityState;
}

export interface ClubLogDelivery {
  readonly logId: string;
  /** Delivery is tracked per trophy period so adding a period reposts history once. */
  readonly period: ClubLogPeriod;
  readonly kind: ClubLogEventKind;
  readonly eventId: string;
}

export interface ClubLogGroup {
  readonly log: ClubLogConfig;
  readonly events: ClubLogEvent[];
  /** Newest stored capacity state for the club, independent of displayed rows. */
  readonly capacity?: ClubLogCapacityState | null;
}
