export const TEST_KEY_PREFIXES = ['sk_test_', 'rk_test_'];

export class TestModeRequiredError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'TestModeRequiredError';
  }
}

// Shows only the part before the second underscore ("sk_live"), never the secret part.
function describeKey(key: unknown): string {
  if (key == null) return 'no key';
  if (typeof key !== 'string') return `a ${typeof key}`;
  if (key.length === 0) return 'an empty string';
  const match = /^([a-z]{2,4}_[a-z]{3,5})_/i.exec(key);
  return match ? `a key starting with "${match[1]}_"` : 'a value that is not a Stripe key';
}

/** Throws unless key is a test mode secret or restricted key. Exact, case sensitive prefix match. */
export function assertTestModeKey(key: unknown): string {
  if (typeof key === 'string' && TEST_KEY_PREFIXES.some((p) => key.startsWith(p))) {
    return key;
  }
  throw new TestModeRequiredError(
    `stripe-clock-scenarios only runs with a test mode key (sk_test_... or rk_test_...). ` +
      `Got ${describeKey(key)}. Test clocks create and delete customers and subscriptions, ` +
      `so anything other than a test key is refused.`
  );
}

/** Second line of defence: every Stripe object carries livemode, so a live one stops the run. */
export function assertNotLive<T>(obj: T, what = 'object'): T {
  if (obj && (obj as { livemode?: unknown }).livemode === true) {
    throw new TestModeRequiredError(
      `Stripe returned a live mode ${what}. Refusing to continue.`
    );
  }
  return obj;
}

/**
 * The client's API key: v17 and later keep it on the authenticator, older versions as
 * "Bearer <key>" in the auth field. undefined when the client does not expose one.
 */
export function clientApiKey(client: unknown): string | undefined {
  if (!client || (typeof client !== 'object' && typeof client !== 'function')) return undefined;
  const c = client as { _authenticator?: { _apiKey?: unknown }; getApiField?: (name: string) => unknown };
  const authenticator = c._authenticator;
  if (authenticator && typeof authenticator._apiKey === 'string') return authenticator._apiKey;
  if (typeof c.getApiField === 'function') {
    let field: unknown;
    try {
      field = c.getApiField('auth');
    } catch (err) {
      field = undefined;
    }
    if (typeof field === 'string') return field.replace(/^Bearer\s+/i, '');
  }
  return undefined;
}

/** Throws if client carries a key that is not a test key; an unreadable key is left to the kit's probe. */
export function assertTestModeClient<T>(client: T): T {
  const key = clientApiKey(client);
  if (key === undefined) return client;
  try {
    assertTestModeKey(key);
  } catch (err: any) {
    throw new TestModeRequiredError(`The Stripe client passed as "client" is not using a test mode key. ${err.message}`);
  }
  return client;
}
