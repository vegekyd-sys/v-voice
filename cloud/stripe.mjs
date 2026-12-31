import Stripe from 'stripe';

// A charge remains marked as having been disputed even when the merchant
// wins. Re-read the disputes for this charge before adjusting the wallet.
export function disputedAmount(charge, page) {
  if (!page?.data?.length || page.has_more) throw Error('Incomplete dispute list');
  let amount = 0;
  for (const item of page.data) {
    if (
      item.charge !== charge.id ||
      item.currency !== charge.currency ||
      !Number.isSafeInteger(item.amount) ||
      item.amount < 0 ||
      item.amount > charge.amount
    )
      throw Error('Invalid dispute');
    if (['won', 'prevented', 'warning_closed'].includes(item.status)) continue;
    amount += item.amount;
  }
  return Math.min(amount, charge.amount);
}

// Only the private server owns a payment key. Keep this adapter separate from
// the connector and the browser build, even in a test installation.
export function stripeProcessor(env = process.env) {
  const mode = env.VOICE_STRIPE_MODE ?? 'off';
  if (mode === 'off') return null;
  const key = env.VOICE_STRIPE_KEY,
    secret = env.VOICE_STRIPE_WEBHOOK;
  if (
    !['test', 'live'].includes(mode) ||
    !new RegExp('^[sr]k_' + mode + '_[a-zA-Z0-9]+$').test(key) ||
    !/^whsec_[a-zA-Z0-9]+$/.test(secret)
  )
    throw Error('Dedicated Stripe credentials required');
  const stripe = new Stripe(key, {maxNetworkRetries: 2, timeout: 10000});
  return {
    live: mode === 'live',
    event(bytes, signature) {
      try {
        return stripe.webhooks.constructEvent(bytes, signature, secret);
      } catch {
        throw Object.assign(Error('签名无效'), {status: 400});
      }
    },
    create({id, cents, credits}, base) {
      return stripe.checkout.sessions.create(
        {
          mode: 'payment',
          client_reference_id: id,
          metadata: {product: 'vvoice', order: id},
          payment_intent_data: {metadata: {product: 'vvoice', order: id}},
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: 'usd',
                unit_amount: cents,
                product_data: {name: 'V Voice · ' + credits.toLocaleString('en-US') + ' 积分'},
              },
            },
          ],
          success_url: base + '?receipt=' + id + '#orders',
          cancel_url: base + '#orders',
        },
        {idempotencyKey: 'vvoice-order-' + id}
      );
    },
    async read(id) {
      const session = await stripe.checkout.sessions.retrieve(id, {
        expand: ['line_items', 'payment_intent.latest_charge'],
      });
      const charge = session.payment_intent?.latest_charge;
      if (charge?.disputed)
        charge.contested = disputedAmount(charge, await stripe.disputes.list({charge: charge.id, limit: 100}));
      return session;
    },
  };
}
