/**
 * The admin panel: searching devices, granting access by hand, issuing keys.
 *
 * This is where the cases that are not a card payment get handled — someone who paid cash, a friend
 * who asked to try it, a device that needs a few more days while a support problem is sorted out.
 *
 * ## Access
 *
 * One token, sent as a bearer header or typed into the login box, checked in constant time. There
 * is no account system because there is one administrator, and a login form with users and password
 * resets would be more code to get wrong than the thing it protects.
 *
 * The token grants the ability to give the product away, so it belongs in a password manager and
 * nowhere else. It is a Worker secret, never in this repository.
 *
 * ## Every action is recorded
 *
 * Grants and revocations write to the events table with a note. Six months from now, "why is this
 * device active?" has an answer, and that is exactly when the question gets asked.
 */

// Only support-safe columns leave D1. SELECT * previously returned the pinned public key, machine
// anchor and purchase-token hash to the browser even though the page did not render them. An admin
// token authorises support work; it is not a reason to widen the consequence of a browser leak.
const ADMIN_DEVICE_COLUMNS = `
  devices.device_id, devices.status, devices.first_seen_at, devices.trial_ends_at,
  devices.purchased_at, devices.expires_at, devices.note, devices.updated_at,
  devices.device_type, devices.platform, devices.manufacturer, devices.model,
  devices.os_version, devices.app_version, devices.last_seen_at,
  devices.activation_country, devices.last_country, devices.country_updated_at,
  devices.display_name, devices.customer_name, devices.customer_email,
  devices.order_reference, devices.support_note,
  devices.archived_at, devices.archived_note,
  CASE
    WHEN devices.google_purchase_token_hash IS NOT NULL THEN 'GOOGLE_PLAY'
    WHEN devices.stripe_session_id IS NOT NULL THEN 'STRIPE'
    WHEN EXISTS (
      SELECT 1 FROM redemption_keys
      WHERE redemption_keys.redeemed_by = devices.device_id
    ) THEN 'ACTIVATION_KEY'
    WHEN devices.purchased_at IS NOT NULL OR devices.status = 'ACTIVE' OR EXISTS (
      SELECT 1 FROM events
      WHERE events.device_id = devices.device_id AND events.kind IN ('granted', 'transferred_in')
    ) THEN 'MANUAL'
    ELSE 'TRIAL'
  END AS source`;

/**
 * Checks the admin token without leaking how much of a guess was right.
 *
 * A string comparison that stops at the first difference reveals, through timing, the length of a
 * correct prefix — enough to recover a token one character at a time. Across a network the signal
 * is small but it is real, and this token gives away the product.
 */
export function isAdmin(request, env) {
  const expected = env.ADMIN_TOKEN;
  if (!expected) return false;

  const header = request.headers.get('authorization') ?? '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (provided.length !== expected.length) return false;

  let difference = 0;
  for (let index = 0; index < provided.length; index += 1) {
    difference |= provided.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

const DEVICE_LIST_LIMIT = 100;

/**
 * Active or trial devices lapsing within a week.
 *
 * Shared by the summary figure and the list it opens, so that the list is the figure.
 */
const EXPIRING_SOON = `
  archived_at IS NULL AND status IN ('ACTIVE', 'TRIAL')
  AND COALESCE(expires_at, trial_ends_at) BETWEEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                                              AND strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days')`;

/**
 * How a device list is ordered.
 *
 * "recent" (default) surfaces whoever just used the app — the shape support needs when chasing a
 * fresh report. "expiring" surfaces whoever is about to lose access — the shape needed to reach a
 * customer before they churn, which recency ordering buries at random depths in the list.
 */
function deviceOrderBy(sort) {
  return sort === 'expiring'
    // Devices with no expiry/trial date sort last, not first — NULL would otherwise collate before
    // every real date and bury the list under rows there is nothing to act on.
    ? `ORDER BY COALESCE(expires_at, trial_ends_at) IS NULL,
               COALESCE(expires_at, trial_ends_at) ASC`
    : 'ORDER BY COALESCE(last_seen_at, updated_at) DESC';
}

/**
 * Every device in a given state, newest first (or soonest-to-expire, see [deviceOrderBy]).
 *
 * The summary counts were the only way in, and a count is not a list: seeing "3 em teste" with no
 * way to find out which three made the panel read as broken. This is what the numbers link to.
 *
 * Capped at [DEVICE_LIST_LIMIT] and paired with the true count so the panel can say "mostrando 100
 * de 340" instead of silently presenting a truncated list as the whole answer.
 */
export async function devicesByStatus(status, env, sort) {
  const wanted = String(status ?? '').toUpperCase();
  const orderBy = deviceOrderBy(sort);

  if (wanted === 'ARCHIVED') {
    const [{ results }, total] = await Promise.all([
      env.DB.prepare(
        `SELECT ${ADMIN_DEVICE_COLUMNS} FROM devices
         WHERE archived_at IS NOT NULL ORDER BY archived_at DESC LIMIT ${DEVICE_LIST_LIMIT}`,
      ).all(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE archived_at IS NOT NULL').first(),
    ]);
    return { devices: results ?? [], total: Number(total?.n ?? 0) };
  }

  if (wanted === 'ALL') {
    const [{ results }, total] = await Promise.all([
      env.DB.prepare(
        `SELECT ${ADMIN_DEVICE_COLUMNS} FROM devices
         WHERE archived_at IS NULL ${orderBy} LIMIT ${DEVICE_LIST_LIMIT}`,
      ).all(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE archived_at IS NULL').first(),
    ]);
    return { devices: results ?? [], total: Number(total?.n ?? 0) };
  }

  if (wanted === 'EXPIRING') {
    const [{ results }, total] = await Promise.all([
      env.DB.prepare(
        `SELECT ${ADMIN_DEVICE_COLUMNS} FROM devices
         WHERE ${EXPIRING_SOON} ${orderBy} LIMIT ${DEVICE_LIST_LIMIT}`,
      ).all(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM devices WHERE ${EXPIRING_SOON}`).first(),
    ]);
    return { devices: results ?? [], total: Number(total?.n ?? 0) };
  }

  if (!['TRIAL', 'ACTIVE', 'EXPIRED', 'REVOKED', 'REFUNDED'].includes(wanted)) {
    return { devices: [], total: 0 };
  }

  const [{ results }, total] = await Promise.all([
    env.DB.prepare(
      `SELECT ${ADMIN_DEVICE_COLUMNS} FROM devices
       WHERE status = ? AND archived_at IS NULL ${orderBy} LIMIT ${DEVICE_LIST_LIMIT}`,
    )
      .bind(wanted)
      .all(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE status = ? AND archived_at IS NULL')
      .bind(wanted)
      .first(),
  ]);
  return { devices: results ?? [], total: Number(total?.n ?? 0) };
}

/**
 * Every non-archived device, unpaginated, for the CSV/backup export.
 *
 * A support-facing list caps itself at [DEVICE_LIST_LIMIT] because nobody reads past the first
 * screen — but "export" means the whole ledger, and silently truncating a download at 100 rows
 * would make the file wrong without saying so.
 */
export async function allDevicesForExport(env) {
  const { results } = await env.DB.prepare(
    `SELECT ${ADMIN_DEVICE_COLUMNS} FROM devices
     WHERE archived_at IS NULL ORDER BY COALESCE(last_seen_at, updated_at) DESC`,
  ).all();
  return results ?? [];
}

/** Everyone who has paid, for the third summary figure. */
export async function paidDevices(env, sort) {
  const orderBy = sort === 'expiring'
    ? `ORDER BY COALESCE(expires_at, trial_ends_at) IS NULL,
               COALESCE(expires_at, trial_ends_at) ASC`
    : 'ORDER BY purchased_at DESC';
  const [{ results }, total] = await Promise.all([
    env.DB.prepare(
      `SELECT ${ADMIN_DEVICE_COLUMNS} FROM devices
       WHERE archived_at IS NULL
         AND (stripe_session_id IS NOT NULL OR google_purchase_token_hash IS NOT NULL)
       ${orderBy} LIMIT ${DEVICE_LIST_LIMIT}`,
    ).all(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM devices WHERE archived_at IS NULL
       AND (stripe_session_id IS NOT NULL OR google_purchase_token_hash IS NOT NULL)`,
    ).first(),
  ]);
  return { devices: results ?? [], total: Number(total?.n ?? 0) };
}

/** Everything on a device card that someone asking for help might quote. */
const SEARCHED_COLUMNS = [
  'device_id', 'mac_address', 'note', 'manufacturer', 'model', 'platform', 'device_type',
  'app_version', 'activation_country', 'last_country',
  'display_name', 'customer_name', 'customer_email', 'order_reference', 'support_note',
];

/**
 * Finds devices by code, hardware, platform, country, note, or the customer's own details.
 *
 * INSTR rather than LIKE: D1 refuses a LIKE pattern over fifty bytes, which an e-mail address can
 * reach. SQLite's LOWER() knows ASCII only, so the accented capitals are lowered one by one, or
 * "João" would not be found by "JOÃO".
 */
export async function searchDevices(query, env) {
  const text = SEARCHED_COLUMNS.map((column) => `COALESCE(${column}, '')`).join(" || ' | ' || ");
  const lowered = [...'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'].reduce(
    (sql, letter) => `REPLACE(${sql}, '${letter}', '${letter.toLowerCase()}')`, `LOWER(${text})`,
  );
  const { results } = await env.DB.prepare(
    `SELECT ${ADMIN_DEVICE_COLUMNS} FROM devices
     WHERE INSTR(${lowered}, ?) > 0
     ORDER BY archived_at IS NOT NULL, COALESCE(last_seen_at, updated_at) DESC
     LIMIT 50`,
  )
    .bind(String(query ?? '').trim().toLowerCase())
    .all();
  return results ?? [];
}

/**
 * Grants a device access by hand.
 *
 * [days] rather than an end date: "give them a month" is how the decision is actually made, and
 * computing the date here removes a chance to typo one.
 *
 * The note is required by convention rather than by the schema — a grant without a reason is one
 * nobody can explain later — and the caller's interface asks for it.
 *
 * Only a device the app has already registered can be granted. Creating the row here made a typo
 * into a licence nobody holds, and made a correct code that had not reached the server yet
 * impossible to register: the app cannot pin its key onto a row that is already worth something.
 *
 * @returns {{ok: true, expiresAt: string}} or {{ok: false, error: string, status: number}}
 */
export async function grantDevice(deviceId, days, note, env) {
  const now = new Date();
  const safeDays = Number(days);
  if (!Number.isInteger(safeDays) || safeDays < 1 || safeDays > 3650) {
    throw new RangeError('grant days must be between 1 and 3650');
  }

  const existing = await env.DB.prepare(
    `SELECT device_id, public_key, status, expires_at, stripe_session_id, google_purchase_token_hash
     FROM devices WHERE device_id = ?`,
  )
    .bind(deviceId)
    .first();
  if (!existing) return { ok: false, error: 'not_registered', status: 404 };
  if (!existing.public_key) return { ok: false, error: 'identity_upgrade_required', status: 409 };

  // "Give more time" must never shorten time the customer already owns, so a term in force is
  // extended. So is one that was only blocked by hand: this is also how a mistaken block is undone,
  // and starting again from today would take two paid years for the few days typed here.
  //
  // A term whose money went back is not owned any more. Its date stays in the row after a refund,
  // and extending it gave a refunded customer the whole two years for a week's goodwill.
  const existingExpiry = Date.parse(existing.expires_at ?? '');
  const inTerm = Number.isFinite(existingExpiry) && existingExpiry > now.getTime();
  const purchase = await purchaseStanding(existing, env);
  const extending = inTerm
    && (existing.status === 'ACTIVE' || (existing.status === 'REVOKED' && purchase === 'GOOD'));
  const startsAt = extending ? existingExpiry : now.getTime();
  const expiresAt = new Date(startsAt + safeDays * 86400000).toISOString();
  // The purchase stays linked to the device while its term is being extended, or while a dispute
  // over it is still open: refunds, disputes and Play cancellations find the device by that link.
  const keepPurchase = extending || purchase === 'DISPUTED' ? 1 : 0;

  const updated = await env.DB.prepare(
    `UPDATE devices SET
       status = 'ACTIVE',
       expires_at = ?,
       stripe_session_id = CASE WHEN ? = 1 THEN stripe_session_id ELSE NULL END,
       google_purchase_token_hash = CASE WHEN ? = 1 THEN google_purchase_token_hash ELSE NULL END,
       archived_at = NULL,
       archived_note = NULL,
       note = ?,
       updated_at = ?
     WHERE device_id = ? AND public_key IS NOT NULL
       AND status = ? AND COALESCE(expires_at, '') = ?`,
  )
    .bind(
      expiresAt,
      keepPurchase,
      keepPurchase,
      note || 'manual grant',
      now.toISOString(),
      deviceId,
      existing.status,
      existing.expires_at ?? '',
    )
    .run();
  // A payment or a refund landed between the read and the write. Nothing was granted, so nothing
  // is recorded, and the administrator is told to try again on the device as it is now.
  if (Number(updated?.meta?.changes ?? 0) === 0) {
    return { ok: false, error: 'device_changed', status: 409 };
  }

  await env.DB.prepare(
    'INSERT INTO events (device_id, kind, detail, created_at) VALUES (?, ?, ?, ?)',
  )
    .bind(deviceId, 'granted', `${safeDays}d: ${note || ''}`.slice(0, 200), now.toISOString())
    .run();
  return { ok: true, expiresAt };
}

/**
 * Whether the purchase behind a device still stands: GOOD, DISPUTED or REVERSED.
 *
 * GOOD also covers a device that never had one — time from a key or a grant has no money to go back.
 */
async function purchaseStanding(device, env) {
  if (device.stripe_session_id) {
    const payment = await env.DB.prepare('SELECT status FROM payments WHERE checkout_session_id = ?')
      .bind(device.stripe_session_id)
      .first();
    if (payment?.status === 'DISPUTED') return 'DISPUTED';
    return payment?.status === 'REFUNDED' ? 'REVERSED' : 'GOOD';
  }
  if (device.google_purchase_token_hash) {
    const purchase = await env.DB.prepare(
      'SELECT status FROM google_play_purchases WHERE purchase_token_hash = ?',
    )
      .bind(device.google_purchase_token_hash)
      .first();
    return ['REFUNDED', 'CANCELLED'].includes(purchase?.status) ? 'REVERSED' : 'GOOD';
  }
  // A Play refund clears the link and leaves REVOKED, which then looks just like a block made by
  // hand, and so does a device whose licence moved to another code. The history tells them apart:
  // what last decided this device's term was the reversal, or the transfer.
  const last = await env.DB.prepare(
    `SELECT kind FROM events
     WHERE device_id = ? AND kind IN (
       'google_play_refunded', 'google_play_cancelled', 'google_play_purchased',
       'purchased', 'redeemed', 'granted', 'transferred_in', 'transferred_out'
     )
     ORDER BY created_at DESC, id DESC LIMIT 1`,
  )
    .bind(device.device_id)
    .first();
  return ['google_play_refunded', 'google_play_cancelled', 'transferred_out'].includes(last?.kind)
    ? 'REVERSED'
    : 'GOOD';
}

/** Whether a device's licence — not its trial — is in force at this moment. */
export function licenceInForce(device, now) {
  if (device?.status !== 'ACTIVE') return false;
  return !device.expires_at || Date.parse(device.expires_at) > now.getTime();
}

/** Whether this code was retired because its licence moved to another one. */
export function retiredByTransfer(device) {
  return String(device?.archived_note ?? '').startsWith('transferred to ');
}

/**
 * Moves a licence from one device code to another, and retires the code it came from.
 *
 * A reinstall gives the same television a new code, and everything the customer owned stays with
 * the old one. Two callers: a customer typing their own key again on the same machine, and the
 * administrator, who also covers card and Play purchases and machines whose anchor changed.
 *
 * Never called from registration. The machine anchor is reported by the client and is not unique on
 * cheap TV boxes, so moving on a match alone would let one box take another customer's licence.
 *
 * Only a licence in force moves: a refunded, blocked or expired one must not come back to life under
 * a new code. The payments and keys move with it, so a later refund still finds the device it paid
 * for. An unfinished Checkout stays: the webhook matches it against the code written in Stripe.
 *
 * @returns {{ok: true, expiresAt: string|null}} or {{ok: false, error: string, status: number}}
 */
export async function transferLicence(fromId, toId, reason, env, now = new Date()) {
  if (fromId === toId) return { ok: false, error: 'same_device', status: 400 };
  const [from, to] = await Promise.all([fromId, toId].map((id) =>
    env.DB.prepare('SELECT * FROM devices WHERE device_id = ?').bind(id).first()));
  if (!from || !to) return { ok: false, error: 'not_registered', status: 404 };
  if (!to.public_key) return { ok: false, error: 'identity_upgrade_required', status: 409 };
  if (!licenceInForce(from, now)) return { ok: false, error: 'nothing_to_transfer', status: 409 };

  const timestamp = now.toISOString();
  // The new code may already hold time of its own. The later date wins: a transfer never takes any.
  const toInForce = licenceInForce(to, now);
  const keepsOwn = toInForce && Boolean(from.expires_at)
    && (!to.expires_at || Date.parse(to.expires_at) > Date.parse(from.expires_at));
  const [winner, other] = keepsOwn ? [to, from] : [from, toInForce ? to : null];
  const expiresAt = winner.expires_at;
  // One purchase at a time is linked to a device: the one that gives the date it ends on. Linked to
  // the other, a refund of the purchase that gave the time would find nothing to take back.
  const linked = [winner, other].find((side) =>
    side?.stripe_session_id || side?.google_purchase_token_hash) ?? winner;
  const purchasedAt = [from.purchased_at, toInForce ? to.purchased_at : null]
    .filter(Boolean).sort().at(-1) ?? null;
  const retiredNote = `transferred to ${toId}`;
  // Retiring the old row comes first and only if neither row moved since it was read. Everything
  // after it applies only if it did, so a purchase or a refund landing in between cancels the whole.
  const retired = `EXISTS (SELECT 1 FROM devices
      WHERE device_id = ? AND archived_at = ? AND archived_note = ?)`;
  const retiredBindings = [fromId, timestamp, retiredNote];

  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE devices SET status = 'REVOKED', stripe_session_id = NULL,
         google_purchase_token_hash = NULL, archived_at = ?, archived_note = ?, updated_at = ?
       WHERE device_id = ? AND status = ? AND COALESCE(expires_at, '') = ? AND updated_at = ?
         AND EXISTS (SELECT 1 FROM devices
           WHERE device_id = ? AND public_key = ? AND status = ?
             AND COALESCE(expires_at, '') = ? AND updated_at = ?)`,
    ).bind(
      timestamp, retiredNote, timestamp,
      fromId, from.status, from.expires_at ?? '', from.updated_at,
      toId, to.public_key, to.status, to.expires_at ?? '', to.updated_at,
    ),
    env.DB.prepare(
      `UPDATE devices SET status = 'ACTIVE', expires_at = ?, purchased_at = ?,
         stripe_session_id = ?, google_purchase_token_hash = ?, note = ?,
         display_name = COALESCE(display_name, ?), customer_name = COALESCE(customer_name, ?),
         customer_email = COALESCE(customer_email, ?), order_reference = COALESCE(order_reference, ?),
         support_note = COALESCE(support_note, ?),
         archived_at = NULL, archived_note = NULL, updated_at = ?
       WHERE device_id = ? AND ${retired}`,
    ).bind(
      expiresAt, purchasedAt, linked.stripe_session_id, linked.google_purchase_token_hash,
      `transferred from ${fromId}`,
      from.display_name, from.customer_name, from.customer_email, from.order_reference,
      from.support_note, timestamp, toId, ...retiredBindings,
    ),
    env.DB.prepare(
      `UPDATE redemption_keys SET redeemed_by = ? WHERE redeemed_by = ? AND ${retired}`,
    ).bind(toId, fromId, ...retiredBindings),
    env.DB.prepare(
      `UPDATE payments SET device_id = ?, updated_at = ?
       WHERE device_id = ? AND status <> 'PENDING' AND ${retired}`,
    ).bind(toId, timestamp, fromId, ...retiredBindings),
    env.DB.prepare(
      `UPDATE google_play_purchases SET device_id = ?, updated_at = ?
       WHERE device_id = ? AND ${retired}`,
    ).bind(toId, timestamp, fromId, ...retiredBindings),
    ...[[fromId, 'transferred_out', toId], [toId, 'transferred_in', fromId]].map(
      ([deviceId, kind, other]) => env.DB.prepare(
        `INSERT INTO events (device_id, kind, detail, created_at)
         SELECT ?, ?, ?, ? WHERE ${retired}`,
      ).bind(
        deviceId, kind, `${other}: ${reason || ''}`.slice(0, 200), timestamp, ...retiredBindings,
      ),
    ),
  ]);
  if (Number(results?.[0]?.meta?.changes ?? 0) === 0) {
    return { ok: false, error: 'device_changed', status: 409 };
  }
  return { ok: true, expiresAt };
}

/**
 * Withdraws access.
 *
 * Used for a refund handled outside Stripe, or a licence issued in error. The row is not deleted —
 * a device that vanishes from the table simply registers again and gets a fresh trial, which is the
 * opposite of what revoking means.
 */
export async function revokeDevice(deviceId, note, env) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    "UPDATE devices SET status = 'REVOKED', note = ?, updated_at = ? WHERE device_id = ?",
  )
    .bind(note || 'revoked', now, deviceId)
    .run();
  await env.DB.prepare(
    'INSERT INTO events (device_id, kind, detail, created_at) VALUES (?, ?, ?, ?)',
  )
    .bind(deviceId, 'revoked', String(note ?? '').slice(0, 200), now)
    .run();
}

/**
 * Removes a device from ordinary lists without deleting its identity, payment or trial history.
 *
 * Physical deletion would let the same installation return as new and receive another trial. An
 * archive is therefore also a revocation, and can be restored later without reconstructing data.
 */
export async function archiveDevice(deviceId, note, env) {
  const now = new Date().toISOString();
  const reason = String(note ?? '').trim().slice(0, 200) || 'removed from admin list';
  const result = await env.DB.prepare(
    `UPDATE devices SET
       status = 'REVOKED', archived_at = ?, archived_note = ?, note = ?, updated_at = ?
     WHERE device_id = ? AND archived_at IS NULL`,
  )
    .bind(now, reason, reason, now, deviceId)
    .run();
  if (Number(result?.meta?.changes ?? 0) === 0) return false;
  await env.DB.batch([
    // Financial dispute recovery treats a later administrative revocation as authoritative. An
    // archive must carry the same marker or a won dispute could silently reactivate a device the
    // administrator explicitly removed.
    env.DB.prepare(
      'INSERT INTO events (device_id, kind, detail, created_at) VALUES (?, ?, ?, ?)',
    ).bind(deviceId, 'revoked', `archived: ${reason}`.slice(0, 200), now),
    env.DB.prepare(
      'INSERT INTO events (device_id, kind, detail, created_at) VALUES (?, ?, ?, ?)',
    ).bind(deviceId, 'archived', reason, now),
  ]);
  return true;
}

/** Restores visibility only. A restored device remains blocked until explicitly granted. */
export async function restoreDevice(deviceId, env) {
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `UPDATE devices SET archived_at = NULL, archived_note = NULL, updated_at = ?
     WHERE device_id = ? AND archived_at IS NOT NULL`,
  ).bind(now, deviceId).run();
  if (Number(result?.meta?.changes ?? 0) === 0) return false;
  await env.DB.prepare(
    'INSERT INTO events (device_id, kind, detail, created_at) VALUES (?, ?, ?, ?)',
  ).bind(deviceId, 'restored', 'restored to admin list; entitlement remains revoked', now).run();
  return true;
}

/** One support-safe device record and its append-only event history. */
export async function deviceDetails(deviceId, env) {
  const device = await env.DB.prepare(
    `SELECT ${ADMIN_DEVICE_COLUMNS} FROM devices WHERE device_id = ?`,
  ).bind(deviceId).first();
  if (!device) return null;
  // Without the daily licence checks: last_seen_at already says when the app was last used, and fifty
  // of them pushed out the purchase or the block this history is opened to find.
  const { results } = await env.DB.prepare(
    `SELECT kind, detail, created_at FROM events
     WHERE device_id = ? AND kind <> 'validated' ORDER BY created_at DESC, id DESC LIMIT 50`,
  ).bind(deviceId).all();
  return { device, events: results ?? [] };
}

/**
 * Creates keys to hand out.
 *
 * Generated here rather than chosen, because a memorable key is a guessable key: 40 bits of
 * randomness from an alphabet without the characters people misread, in the `XXXX-XXXX` shape that
 * survives being written on paper and read back.
 */
export async function createKeys(count, days, note, env) {
  const now = new Date().toISOString();
  const created = [];

  for (let index = 0; index < Math.min(count, 100); index += 1) {
    const code = randomKey();
    await env.DB.prepare(
      'INSERT INTO redemption_keys (key_code, grant_days, created_at, note) VALUES (?, ?, ?, ?)',
    )
      .bind(code, days, now, note || null)
      .run();
    created.push(code);
  }

  return created;
}

/**
 * Cancels a key that has not been used.
 *
 * A code sent to the wrong person, or generated by mistake, is otherwise live for ever with no way
 * to take it back. Cancelling is a deletion rather than a flag: an unused key holds no history worth
 * keeping, and a deleted row cannot be redeemed by any code path, present or future.
 *
 * A **redeemed** key is deliberately left alone. Deleting it would break the link between a device
 * and how it was activated, and would let the same code be issued again; the way to take back what a
 * redeemed key granted is to revoke the device it activated.
 *
 * @returns true when a key was cancelled, false when it did not exist or had already been used
 */
export async function cancelKey(keyCode, env) {
  const code = normaliseRedemptionKey(keyCode);
  if (!code) return false;

  const result = await env.DB.prepare(
    'DELETE FROM redemption_keys WHERE key_code = ? AND redeemed_by IS NULL',
  )
    .bind(code)
    .run();

  const cancelled = Number(result?.meta?.changes ?? 0) > 0;
  if (cancelled) {
    // Recorded against the code rather than a device, because no device was ever involved. Without
    // this, a key that vanishes from the list has no explanation six months later.
    await env.DB.prepare(
      'INSERT INTO events (device_id, kind, detail, created_at) VALUES (?, ?, ?, ?)',
    )
      .bind(null, 'key_cancelled', code, new Date().toISOString())
      .run();
  }
  return cancelled;
}

/** Unused keys first: they still work, so they are the ones that must stay within reach. */
export async function listKeys(env) {
  const [{ results }, total] = await Promise.all([
    env.DB.prepare(
      `SELECT * FROM redemption_keys
       ORDER BY redeemed_by IS NOT NULL, created_at DESC LIMIT 500`,
    ).all(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM redemption_keys').first(),
  ]);
  return { keys: results ?? [], total: Number(total?.n ?? 0) };
}

/** The history of one device, for the questions that arrive months later. */
export async function deviceHistory(deviceId, env) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM events WHERE device_id = ? ORDER BY created_at DESC LIMIT 100',
  )
    .bind(deviceId)
    .all();
  return results ?? [];
}

/** How the business is doing, in the three numbers worth seeing on arrival. */
export async function summary(env) {
  const active = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM devices WHERE status = 'ACTIVE' AND archived_at IS NULL",
  ).first();
  const trial = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM devices WHERE status = 'TRIAL' AND archived_at IS NULL",
  ).first();
  const paid = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM devices
     WHERE archived_at IS NULL
       AND (stripe_session_id IS NOT NULL OR google_purchase_token_hash IS NOT NULL)`,
  ).first();
  const revoked = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM devices WHERE status = 'REVOKED' AND archived_at IS NULL",
  ).first();
  const expired = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM devices WHERE status = 'EXPIRED' AND archived_at IS NULL",
  ).first();
  const archived = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM devices WHERE archived_at IS NOT NULL',
  ).first();
  // Active or trial devices lapsing within a week — the number that says how many customers are
  // about to lose access, and therefore how many are worth reaching before that happens rather than
  // after. "expired" only ever counts what has *already* been lost.
  const expiringSoon = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM devices WHERE ${EXPIRING_SOON}`,
  ).first();
  return {
    active: active?.n ?? 0,
    trial: trial?.n ?? 0,
    paid: paid?.n ?? 0,
    revoked: revoked?.n ?? 0,
    expired: expired?.n ?? 0,
    archived: archived?.n ?? 0,
    expiringSoon: expiringSoon?.n ?? 0,
  };
}

/** Whether an e-mail typed for support can be saved. An empty one can: that clears the field. */
export function supportEmailAccepted(value) {
  return supportText(value, 254) === null || supportEmail(value) !== null;
}

/** Updates optional support labels; licence state and payment ownership are deliberately untouched. */
export async function updateDeviceSupport(deviceId, values, env) {
  const clean = {
    displayName: supportText(values?.displayName, 80),
    customerName: supportText(values?.customerName, 100),
    customerEmail: supportEmail(values?.customerEmail),
    orderReference: supportText(values?.orderReference, 100),
    supportNote: supportText(values?.supportNote, 500),
  };
  const result = await env.DB.prepare(
    `UPDATE devices SET display_name = ?, customer_name = ?, customer_email = ?,
       order_reference = ?, support_note = ?, updated_at = ? WHERE device_id = ?`,
  ).bind(
    clean.displayName, clean.customerName, clean.customerEmail,
    clean.orderReference, clean.supportNote, new Date().toISOString(), deviceId,
  ).run();
  return Number(result?.meta?.changes ?? 0) > 0;
}

export async function recordAdminAudit(actor, action, deviceId, detail, country, env) {
  await env.DB.prepare(
    `INSERT INTO admin_audit (actor, action, device_id, detail, country, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(
    supportText(actor, 80) || 'Administrador',
    supportText(action, 60) || 'unknown',
    deviceId || null,
    supportText(detail, 500),
    /^[A-Z]{2}$/.test(String(country ?? '').toUpperCase()) ? String(country).toUpperCase() : null,
    new Date().toISOString(),
  ).run();
}

export async function listAdminAudit(env) {
  const { results } = await env.DB.prepare(
    `SELECT actor, action, device_id, detail, country, created_at
     FROM admin_audit ORDER BY created_at DESC, id DESC LIMIT 200`,
  ).all();
  return results ?? [];
}

export async function financialOverview(env) {
  const { results: stripe } = await env.DB.prepare(
    `SELECT payments.device_id, payments.status, payments.amount_minor,
       payments.amount_refunded_minor, payments.currency, payments.paid_at,
       payments.created_at, payments.updated_at, devices.last_country
     FROM payments LEFT JOIN devices ON devices.device_id = payments.device_id
     ORDER BY payments.status = 'PENDING', payments.created_at DESC LIMIT 200`,
  ).all();
  const { results: googlePlay } = await env.DB.prepare(
    `SELECT google_play_purchases.device_id, google_play_purchases.status,
       google_play_purchases.purchase_completed_at, google_play_purchases.expires_at,
       google_play_purchases.test_purchase, google_play_purchases.created_at,
       google_play_purchases.updated_at, devices.last_country
     FROM google_play_purchases
     LEFT JOIN devices ON devices.device_id = google_play_purchases.device_id
     ORDER BY google_play_purchases.created_at DESC LIMIT 200`,
  ).all();
  // Pressing the buy button records a PENDING row before anyone pays. Those are counted apart: a
  // checkout left open is not a payment, though some payment methods do stay pending for days.
  const { results: monthly } = await env.DB.prepare(
    `SELECT substr(COALESCE(paid_at, created_at), 1, 7) AS month, currency,
       COUNT(*) AS payments,
       SUM(amount_minor) AS gross_minor,
       SUM(amount_refunded_minor) AS refunded_minor
     FROM payments WHERE status <> 'PENDING' GROUP BY month, currency ORDER BY month DESC, currency LIMIT 36`,
  ).all();
  const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM payments WHERE status = 'PENDING'").first();
  return {
    stripe: stripe ?? [],
    googlePlay: googlePlay ?? [],
    monthly: monthly ?? [],
    openCheckouts: Number(open?.n ?? 0),
  };
}

export async function recordSecurityAlert(deviceId, kind, severity, detail, env) {
  const recorded = await securityAlertStatement(deviceId, kind, severity, detail, env).run();
  if (Number(recorded?.meta?.changes ?? 0) === 0) return false;

  // A CRITICAL alert sits unread until someone opens the panel and clicks "Alertas" — for a single
  // administrator, that can be days. This is the one severity worth pushing to somewhere already
  // being watched, so it does not depend on remembering to check.
  if (severity === 'CRITICAL') await notifyAlertWebhook(kind, detail, deviceId, env);
  return true;
}

/**
 * The write behind an alert, for a caller that needs it in the same batch as what it reports.
 *
 * Writes nothing while the same alert for the device is still open from the last 24 hours, or when
 * [condition] does not hold. The caller sends the webhook itself, once the batch is stored.
 */
export function securityAlertStatement(
  deviceId, kind, severity, detail, env, condition = '1 = 1', bindings = [],
) {
  const cleanSeverity = ['INFO', 'WARNING', 'CRITICAL'].includes(severity) ? severity : 'INFO';
  const cleanKind = supportText(kind, 60) || 'unknown';
  return env.DB.prepare(
    `INSERT INTO security_alerts (device_id, kind, severity, detail, observed_at)
     SELECT ?, ?, ?, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM security_alerts
       WHERE COALESCE(device_id, '') = COALESCE(?, '') AND kind = ? AND resolved_at IS NULL
         AND observed_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')
     ) AND ${condition}`,
  ).bind(
    deviceId || null, cleanKind, cleanSeverity, supportText(detail, 500), new Date().toISOString(),
    deviceId || null, cleanKind, ...bindings,
  );
}

/**
 * Best-effort push of a CRITICAL alert to an external webhook (Slack, Discord, Telegram — anything
 * that accepts a JSON POST body. Slack and Discord read the message from different fields —
 * `text` and `content` respectively — and silently ignore whichever field they do not recognise,
 * so sending both lets one URL work with either without configuration.
 *
 * Deliberately silent on failure: a webhook outage must never block or fail the request that
 * triggered the alert. The alert is already durable in `security_alerts` — this is a convenience
 * notification, not the record of truth.
 */
export async function notifyAlertWebhook(kind, detail, deviceId, env) {
  if (!env.ADMIN_ALERT_WEBHOOK_URL) return;
  const message = `🚨 IPTV BURO — alerta crítico: ${kind}`
    + (deviceId ? ` (dispositivo ${deviceId})` : '')
    + (detail ? `\n${supportText(detail, 500)}` : '');
  try {
    await fetch(env.ADMIN_ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: message, content: message }),
    });
  } catch {
    // Network failure, DNS failure, webhook down — none of it is this request's problem.
  }
}

/**
 * Notes a rejected admin login attempt and raises an alert once they cluster.
 *
 * There is exactly one administrator and one valid token, so any volume of failed sign-ins is
 * either that person mistyping — rare, and self-limiting after a try or two — or somebody guessing
 * against the token or the TOTP code. `admin_audit` already exists for "what did the administrator
 * do"; a rejected attempt has no authenticated actor, so it is recorded there as a system entry
 * rather than requiring a table of its own for one counter.
 */
export async function recordFailedAdminLogin(reason, country, env) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO admin_audit (actor, action, device_id, detail, country, created_at)
     VALUES ('sistema', 'ADMIN_LOGIN_REJECTED', NULL, ?, ?, ?)`,
  ).bind(
    supportText(reason, 60) || 'unknown',
    /^[A-Z]{2}$/.test(String(country ?? '').toUpperCase()) ? String(country).toUpperCase() : null,
    now,
  ).run();

  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM admin_audit
     WHERE action = 'ADMIN_LOGIN_REJECTED' AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-15 minutes')`,
  ).first();
  if (Number(recent?.n ?? 0) >= 5) {
    await recordSecurityAlert(
      null, 'REPEATED_ADMIN_LOGIN_FAILURES', 'CRITICAL',
      `${recent.n} tentativas de login administrativo recusadas em 15 minutos`, env,
    );
  }
}

export async function recordFailedRedemption(deviceId, reason, env) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO events (device_id, kind, detail, created_at) VALUES (?, ?, ?, ?)',
  ).bind(deviceId, 'redeem_failed', supportText(reason, 100), now).run();
  // The cutoff in the same ISO shape as created_at. SQLite's datetime() writes a space where ISO
  // has a "T", and as text every ISO time sorts after it — so the window was "since midnight UTC",
  // not fifteen minutes, and one bad attempt in the morning plus four in the evening raised an alert.
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM events WHERE device_id = ? AND kind = 'redeem_failed'
       AND created_at >= ?`,
  ).bind(deviceId, since).first();
  if (Number(recent?.n ?? 0) >= 5) {
    await recordSecurityAlert(
      deviceId, 'REPEATED_INVALID_KEYS', 'WARNING',
      `${recent.n} tentativas de chave recusadas em 15 minutos`, env,
    );
  }
}

export async function listSecurityAlerts(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, device_id, kind, severity, detail, observed_at, resolved_at, resolution_note
     FROM security_alerts ORDER BY resolved_at IS NULL DESC, observed_at DESC LIMIT 200`,
  ).all();
  return results ?? [];
}

export async function resolveSecurityAlert(id, note, env) {
  const result = await env.DB.prepare(
    `UPDATE security_alerts SET resolved_at = ?, resolution_note = ?
     WHERE id = ? AND resolved_at IS NULL`,
  ).bind(new Date().toISOString(), supportText(note, 300) || 'revisado', Number(id)).run();
  return Number(result?.meta?.changes ?? 0) > 0;
}

/** Support-safe recovery export. Cryptographic keys, purchase tokens and unused activation codes stay out. */
export async function adminBackup(env) {
  const { results: devices } = await env.DB.prepare(
    `SELECT ${ADMIN_DEVICE_COLUMNS} FROM devices ORDER BY updated_at DESC`,
  ).all();
  const { results: events } = await env.DB.prepare(
    `SELECT device_id, kind, detail, created_at FROM events
     WHERE kind <> 'validated' ORDER BY created_at DESC LIMIT 10000`,
  ).all();
  const finances = await financialOverview(env);
  const audit = await listAdminAudit(env);
  return {
    format: 'iptvburo-admin-backup-v1',
    createdAt: new Date().toISOString(),
    devices: devices ?? [],
    events: events ?? [],
    finances,
    audit,
  };
}

function supportText(value, maximum) {
  const clean = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, maximum) : null;
}

function supportEmail(value) {
  const clean = supportText(value, 254);
  if (!clean) return null;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean) ? clean.toLowerCase() : null;
}

/**
 * No 0/O and no 1/I: these get written down and read back, and those are the pairs people confuse.
 */
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const body = Array.from(bytes, (byte) => KEY_ALPHABET[byte % KEY_ALPHABET.length]).join('');
  return `${body.slice(0, 4)}-${body.slice(4, 8)}`;
}

/**
 * A redemption key as it is stored, from however it was typed.
 *
 * On a television remote the dash is on another keyboard page, so people type the eight characters
 * together or with a space. Anything that is not a key of this shape keeps its own text.
 */
export function normaliseRedemptionKey(value) {
  const text = String(value ?? '').trim().toUpperCase();
  const body = text.replace(/[\s\-\u2010-\u2015]/g, '');
  return body.length === 8 && [...body].every((character) => KEY_ALPHABET.includes(character))
    ? `${body.slice(0, 4)}-${body.slice(4)}`
    : text;
}
