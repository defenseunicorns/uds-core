/**
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

/**
 * Helper function to wait for a specified duration
 */
const wait = (ms: number): Promise<void> => {
  return new Promise(resolve => setTimeout(resolve, ms));
};

/**
 * Generic polling function that repeatedly calls a check function until validation passes or timeout.
 * Uses fast-start exponential backoff starting at min(1000ms, intervalMs) and doubling up to intervalMs.
 * @param checkFn - Function to call repeatedly that returns a value to validate
 * @param validateFn - Function that validates the result from checkFn
 * @param description - Description of what is being polled for logging
 * @param timeoutMs - Maximum time to poll before timing out (default: 120000ms)
 * @param intervalMs - Maximum time between polling attempts (default: 10000ms)
 * @returns Promise that resolves to the successful result or throws on timeout
 */
export const pollUntilSuccess = async <T>(
  checkFn: () => Promise<T>,
  validateFn: (result: T) => boolean,
  description: string,
  timeoutMs: number = 120000,
  intervalMs: number = 10000,
): Promise<T> => {
  const startTime = Date.now();
  const maxIntervalMs = Math.max(0, intervalMs);
  let currentDelayMs = Math.min(1000, maxIntervalMs);
  let attempt = 0;

  while (Date.now() - startTime < timeoutMs) {
    attempt++;
    console.log(`Attempt ${attempt}: ${description}...`);

    let failureMessage: string;
    try {
      const result = await checkFn();
      if (validateFn(result)) {
        console.log(`Success: ${description}`);
        return result;
      }
      failureMessage = "Not ready";
    } catch (error) {
      failureMessage = `Error: ${error}`;
    }

    const remainingMs = timeoutMs - (Date.now() - startTime);
    if (remainingMs <= 0) {
      break;
    }

    const sleepMs = Math.min(currentDelayMs, remainingMs);
    console.log(`${failureMessage}, retrying in ${sleepMs / 1000}s...`);
    await wait(sleepMs);
    currentDelayMs = Math.min(currentDelayMs * 2, maxIntervalMs);
  }

  throw new Error(`Timeout after ${timeoutMs / 1000}s waiting for: ${description}`);
};
