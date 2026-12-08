/**
 * For a test's hub: a wake caused by agent posts alone starts without the daemon's delay (2 s after
 * the last of them, at most 8 s after the first), so that no test waits for it. The delay's own
 * tests give their hub short values of their own.
 */
export const NO_WAKE_DELAY = { agentWakeDelayMs: 0, agentWakeDelayMaxMs: 0 } as const;
