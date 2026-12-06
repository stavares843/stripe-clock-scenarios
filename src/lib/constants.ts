/** Statuses renewal-fails accepts once dunning runs out. */
export const END_STATUSES = ['canceled', 'unpaid', 'paused', 'past_due'] as const;
export type RenewalEndStatus = (typeof END_STATUSES)[number];

/** Stripe's test values for dispute evidence: they close the dispute as won or lost. */
export const EVIDENCE = ['winning_evidence', 'losing_evidence'] as const;
export type Evidence = (typeof EVIDENCE)[number];

/** Narrows a string to one of `values`. */
export function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return (values as readonly unknown[]).includes(value);
}
