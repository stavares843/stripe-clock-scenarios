'use strict';

const TEST_KEY_PREFIXES = ['sk_test_', 'rk_test_'];

class TestModeRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TestModeRequiredError';
  }
}

// Describe a key without printing it. Only the part before the second
// underscore is shown ("sk_live", "pk_test"), never the secret part.
function describeKey(key) {
  if (key == null) return 'no key';
  if (typeof key !== 'string') return `a ${typeof key}`;
  if (key.length === 0) return 'an empty string';
  const match = /^([a-z]{2,4}_[a-z]{3,5})_/i.exec(key);
  return match ? `a key starting with "${match[1]}_"` : 'a value that is not a Stripe key';
}

/**
 * Throws unless `key` is a Stripe test mode secret or restricted key.
 * Exact, case sensitive prefix match: "SK_TEST_..." or " sk_test_..." are refused.
 */
function assertTestModeKey(key) {
  if (typeof key === 'string' && TEST_KEY_PREFIXES.some((p) => key.startsWith(p))) {
    return key;
  }
  throw new TestModeRequiredError(
    `stripe-clock-scenarios only runs with a test mode key (sk_test_... or rk_test_...). ` +
      `Got ${describeKey(key)}. Test clocks create and delete customers and subscriptions, ` +
      `so anything other than a test key is refused.`
  );
}

/**
 * Second line of defence: every object Stripe returns carries `livemode`.
 * If one ever comes back as live, stop before doing anything else.
 */
function assertNotLive(obj, what = 'object') {
  if (obj && obj.livemode === true) {
    throw new TestModeRequiredError(
      `Stripe returned a live mode ${what}. Refusing to continue.`
    );
  }
  return obj;
}

/**
 * Reads the API key out of a Stripe client, for the stripe-node versions in
 * the peer range. v15 and later keep it on the request authenticator; older
 * versions keep "Bearer <key>" in the "auth" API field. Returns undefined when
 * the client does not expose a key (a custom authenticator, or a test double).
 */
function clientApiKey(client) {
  if (!client || (typeof client !== 'object' && typeof client !== 'function')) return undefined;
  const authenticator = client._authenticator;
  if (authenticator && typeof authenticator._apiKey === 'string') return authenticator._apiKey;
  if (typeof client.getApiField === 'function') {
    let field;
    try {
      field = client.getApiField('auth');
    } catch (err) {
      field = undefined;
    }
    if (typeof field === 'string') return field.replace(/^Bearer\s+/i, '');
  }
  return undefined;
}

/**
 * Throws if `client` carries a key that is not a test mode key. A client whose
 * key cannot be read passes here; the kit's test mode probe covers it.
 */
function assertTestModeClient(client) {
  const key = clientApiKey(client);
  if (key === undefined) return client;
  try {
    assertTestModeKey(key);
  } catch (err) {
    throw new TestModeRequiredError(`The Stripe client passed as "client" is not using a test mode key. ${err.message}`);
  }
  return client;
}

module.exports = {
  assertTestModeKey,
  assertTestModeClient,
  assertNotLive,
  clientApiKey,
  TestModeRequiredError,
  TEST_KEY_PREFIXES,
};
