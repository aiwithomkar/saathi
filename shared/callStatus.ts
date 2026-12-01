/** A call remains active until the provider explicitly reports a terminal state. */
export const BOLNA_TERMINAL_STATUSES = new Set(['completed', 'no-answer', 'busy', 'failed', 'canceled', 'stopped', 'error', 'balance-low']);
export const isActiveCallStatus = (status: string): boolean => !BOLNA_TERMINAL_STATUSES.has(status);
