/** An error whose message is safe and useful to show to the person or model. */
export class UserError extends Error {}

const TIMEOUT_MS = 20_000;
const RETRY_STATUS = new Set([429, 503, 504]);

/** Retries rate limits, unavailability and connection failures twice. Only for requests that are safe to repeat. */
export async function fetchRetry(url: string, init: RequestInit = {}, retries = 2): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let response: Response | undefined;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      if ((error as Error).name === "TimeoutError") throw new UserError("Google did not answer in time. Try again.");
      if (attempt >= retries) throw new UserError("Could not connect to Google. Check the network and try again.");
    }
    if (response && (!RETRY_STATUS.has(response.status) || attempt >= retries)) return response;
    const after = response?.headers.get("retry-after");
    const wait = after ? Number(after) * 1000 || 0 : 500 * 2 ** attempt;
    await response?.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 10_000) + Math.random() * 250));
  }
}
