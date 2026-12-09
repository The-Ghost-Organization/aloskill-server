#!/usr/bin/env node
/**
 * Remove test users and everything they created, keeping admin accounts.
 *
 * Safe by default: without --execute it runs every delete inside one
 * transaction, prints what it removed, then ROLLS BACK. Nothing changes.
 *
 *   node scripts/cleanup-test-data.mjs                      # dry run (default)
 *   node scripts/cleanup-test-data.mjs --list               # dry run + list every user/course/book that would go
 *   node scripts/cleanup-test-data.mjs --execute --confirm=<N>
 *
 * Options
 *   --keep=a@x.com,b@y.com   Also keep these accounts (admins are always kept).
 *   --content=keep|delete    Courses, books, products and bundles owned by deleted
 *                            users. keep (default): books/products move to the
 *                            --reassign-to admin, courses and bundles stay.
 *                            delete: they are removed with their orders/enrollments.
 *   --reassign-to=email      Admin who receives kept books/products (default: oldest admin).
 *   --include-admin-activity Also wipe the kept users' own orders, payments, enrollments,
 *                            progress, quiz results, reviews, wishlists, notes, points,
 *                            promo plays and notifications. Their accounts stay.
 *   --execute                Commit instead of rolling back.
 *   --confirm=<N>            Required with --execute: the number of users the dry run
 *                            said it would delete. Stops if the data changed meanwhile.
 *
 * Reads DATABASE_URL from the environment (or .env). Take a backup first:
 *   pg_dump "$DATABASE_URL" -Fc -f aloskill-backup-$(date +%F).dump
 *
 * Not touched: uploaded files in storage (avatars, videos, book files), Redis caches.
 */
import 'dotenv/config';
import pg from 'pg';

// ---------------------------------------------------------------- arguments
const args = Object.fromEntries(
  process.argv.slice(2).map(arg => {
    const [key, ...rest] = arg.replace(/^--/, '').split('=');
    return [key, rest.length ? rest.join('=') : true];
  })
);
const known = [
  'keep',
  'content',
  'reassign-to',
  'include-admin-activity',
  'execute',
  'confirm',
  'list',
  'help',
];
const unknown = Object.keys(args).filter(key => !known.includes(key));
if (args.help || unknown.length) {
  if (unknown.length) console.error(`Unknown option(s): ${unknown.join(', ')}\n`);
  console.error(
    'Usage: node scripts/cleanup-test-data.mjs [--list] [--keep=emails] [--content=keep|delete]'
  );
  console.error('       [--reassign-to=email] [--include-admin-activity] [--execute --confirm=N]');
  process.exit(unknown.length ? 1 : 0);
}

const keepEmails = String(args.keep === true ? '' : (args.keep ?? ''))
  .split(',')
  .map(email => email.trim().toLowerCase())
  .filter(Boolean);
const contentMode = args.content ?? 'keep';
if (!['keep', 'delete'].includes(contentMode)) {
  console.error('--content must be keep or delete');
  process.exit(1);
}
const execute = Boolean(args.execute);
const confirm = args.confirm === undefined ? null : Number(args.confirm);
const includeAdminActivity = Boolean(args['include-admin-activity']);
const reassignTo =
  typeof args['reassign-to'] === 'string' ? args['reassign-to'].toLowerCase() : null;

if (execute && (confirm === null || !Number.isInteger(confirm))) {
  console.error('--execute needs --confirm=<number of users to delete>, taken from the dry run.');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}

// ---------------------------------------------------------------- helpers
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
const report = [];
let existing = new Set();

const q = (sql, params = []) => client.query(sql, params);
const has = (...tables) => tables.every(table => existing.has(table));
const count = async table => Number((await q(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);

/** Runs a statement only if every table it needs exists, and records rows affected. */
const step = async (label, tables, sql, params = []) => {
  if (!has(...tables)) {
    report.push([label, 'skipped (table missing)']);
    return 0;
  }
  const result = await q(sql, params);
  report.push([label, result.rowCount]);
  return result.rowCount;
};

/** Temp table of ids. */
const idSet = async (name, tables, selectSql, params = []) => {
  if (has(...tables)) {
    await q(`CREATE TEMP TABLE ${name} ON COMMIT DROP AS ${selectSql}`, params);
  } else {
    await q(`CREATE TEMP TABLE ${name} (id text) ON COMMIT DROP`);
  }
  await q(`CREATE INDEX ON ${name} (id)`);
  return count(name);
};

// ---------------------------------------------------------------- main
const main = async () => {
  await client.connect();
  const { rows: dbInfo } = await q(
    'SELECT current_database() AS db, inet_server_addr()::text AS host'
  );
  existing = new Set(
    (await q(`SELECT tablename FROM pg_tables WHERE schemaname = current_schema()`)).rows.map(
      r => r.tablename
    )
  );
  if (!has('users', 'user_role_assignments'))
    throw new Error('This does not look like the Aloskill database.');

  console.log(`Database: ${dbInfo[0].db} on ${dbInfo[0].host ?? 'local socket'}`);
  console.log(
    `Mode: ${execute ? 'EXECUTE (will commit)' : 'DRY RUN (will roll back)'}; content=${contentMode}` +
      `${includeAdminActivity ? '; include-admin-activity' : ''}\n`
  );

  await q('BEGIN');
  await q(`SET LOCAL lock_timeout = '10s'`);

  // ---------- who stays, who goes
  await idSet(
    '_keep_users',
    ['users'],
    `SELECT u.id FROM users u
      WHERE EXISTS (SELECT 1 FROM user_role_assignments r WHERE r."userId" = u.id AND r.role = 'ADMIN')
         OR lower(u.email) = ANY($1::text[])`,
    [keepEmails]
  );
  const { rows: keptRows } = await q(
    `SELECT u.email, u."createdAt",
            EXISTS (SELECT 1 FROM user_role_assignments r WHERE r."userId" = u.id AND r.role = 'ADMIN') AS admin
       FROM users u JOIN _keep_users k ON k.id = u.id ORDER BY u."createdAt"`
  );
  const missingKeep = keepEmails.filter(
    email => !keptRows.some(row => row.email.toLowerCase() === email)
  );
  if (missingKeep.length) throw new Error(`--keep email(s) not found: ${missingKeep.join(', ')}`);
  const admins = keptRows.filter(row => row.admin);
  if (!admins.length) throw new Error('No ADMIN account found. Refusing to delete every user.');

  const delUsers = await idSet(
    '_del_users',
    ['users'],
    `SELECT id FROM users WHERE id NOT IN (SELECT id FROM _keep_users)`
  );
  await idSet(
    '_del_profiles',
    ['instructor_profiles'],
    `SELECT id FROM instructor_profiles WHERE "userId" IN (SELECT id FROM _del_users)`
  );
  // Users whose activity (orders, enrollments, progress...) is wiped.
  await idSet(
    '_act_users',
    ['users'],
    includeAdminActivity ? `SELECT id FROM users` : `SELECT id FROM _del_users`
  );

  const target = reassignTo
    ? admins.find(row => row.email.toLowerCase() === reassignTo)
    : admins[0];
  if (!target) throw new Error(`--reassign-to ${reassignTo} is not an admin account.`);
  const targetId = (await q('SELECT id FROM users WHERE lower(email) = lower($1)', [target.email]))
    .rows[0].id;

  // ---------- content owned by deleted users
  const del = contentMode === 'delete';
  await idSet(
    '_del_courses',
    ['courses', 'course_instructors'],
    del
      ? `SELECT c.id FROM courses c
          WHERE (c."createdById" IN (SELECT id FROM _del_profiles)
                 OR EXISTS (SELECT 1 FROM course_instructors ci WHERE ci."courseId" = c.id AND ci."instructorId" IN (SELECT id FROM _del_profiles)))
            AND NOT EXISTS (SELECT 1 FROM course_instructors ci WHERE ci."courseId" = c.id AND ci."instructorId" NOT IN (SELECT id FROM _del_profiles))`
      : `SELECT id FROM courses WHERE false`
  );
  await idSet(
    '_del_books',
    ['books'],
    del
      ? `SELECT id FROM books WHERE "ownerId" IN (SELECT id FROM _del_users)`
      : `SELECT id FROM books WHERE false`
  );
  await idSet(
    '_del_products',
    ['products'],
    del
      ? `SELECT id FROM products WHERE "ownerId" IN (SELECT id FROM _del_users)`
      : `SELECT id FROM products WHERE false`
  );
  await idSet(
    '_del_bundles',
    ['bundles'],
    del
      ? `SELECT id FROM bundles WHERE "instructorId" IN (SELECT id FROM _del_profiles)`
      : `SELECT id FROM bundles WHERE false`
  );

  // ---------- money: orders, payments, finance, payouts
  await idSet(
    '_del_orders',
    ['orders', 'order_items'],
    `SELECT o.id FROM orders o
      WHERE o."userId" IN (SELECT id FROM _act_users)
         OR EXISTS (SELECT 1 FROM order_items oi WHERE oi."orderId" = o.id AND (
              oi."courseId" IN (SELECT id FROM _del_courses)
           OR oi."bookId" IN (SELECT id FROM _del_books)
           OR oi."productId" IN (SELECT id FROM _del_products)))`
  );
  await idSet(
    '_del_payments',
    ['payment_transactions'],
    `SELECT id FROM payment_transactions
      WHERE "userId" IN (SELECT id FROM _act_users) OR "orderId" IN (SELECT id FROM _del_orders)`
  );
  await idSet(
    '_del_fin',
    ['financial_entries'],
    `SELECT id FROM financial_entries
      WHERE "orderId" IN (SELECT id FROM _del_orders)
         OR "paymentId" IN (SELECT id FROM _del_payments)
         OR "instructorId" IN (SELECT id FROM _del_users)`
  );
  if (has('financial_entries')) {
    // A reversal points at its original entry: take reversals of deleted entries too.
    for (;;) {
      const added = await q(`INSERT INTO _del_fin SELECT id FROM financial_entries
        WHERE "reversalOfId" IN (SELECT id FROM _del_fin) AND id NOT IN (SELECT id FROM _del_fin)`);
      if (!added.rowCount) break;
    }
  }
  await idSet(
    '_del_payouts',
    ['payouts', 'payout_items'],
    `SELECT id FROM payouts
      WHERE "instructorId" IN (SELECT id FROM _del_users)
         OR id IN (SELECT "payoutId" FROM payout_items WHERE "earningId" IN (SELECT id FROM _del_fin))`
  );
  await idSet(
    '_del_shipping',
    ['orders', 'shipping_addresses'],
    `SELECT DISTINCT "shippingAddressId" AS id FROM orders
      WHERE id IN (SELECT id FROM _del_orders) AND "shippingAddressId" IS NOT NULL`
  );

  // ---------- preview lists
  const preview = {
    users: (
      await q(`SELECT u.email, coalesce(array_to_string(array_agg(r.role ORDER BY r.role), ','), '-') AS roles, u."createdAt"::date AS created
                       FROM users u LEFT JOIN user_role_assignments r ON r."userId" = u.id
                      WHERE u.id IN (SELECT id FROM _del_users) GROUP BY u.id ORDER BY u."createdAt"`)
    ).rows,
    courses: has('courses')
      ? (
          await q(
            `SELECT title, status FROM courses WHERE id IN (SELECT id FROM _del_courses) ORDER BY title`
          )
        ).rows
      : [],
    books: has('books')
      ? (
          await q(
            `SELECT title, status FROM books WHERE id IN (SELECT id FROM _del_books) ORDER BY title`
          )
        ).rows
      : [],
    products: has('products')
      ? (
          await q(
            `SELECT title, status FROM products WHERE id IN (SELECT id FROM _del_products) ORDER BY title`
          )
        ).rows
      : [],
  };
  const orphanNotes = [];
  if (!del && has('courses', 'course_instructors')) {
    const { rows } = await q(`SELECT c.title FROM courses c
      WHERE EXISTS (SELECT 1 FROM course_instructors ci WHERE ci."courseId" = c.id AND ci."instructorId" IN (SELECT id FROM _del_profiles))
        AND NOT EXISTS (SELECT 1 FROM course_instructors ci WHERE ci."courseId" = c.id AND ci."instructorId" NOT IN (SELECT id FROM _del_profiles))
      ORDER BY c.title`);
    if (rows.length)
      orphanNotes.push(
        `${rows.length} course(s) will be left with no instructor: ${rows.map(r => r.title).join('; ')}`
      );
  }
  if (!del && has('books')) {
    const n = Number(
      (await q(`SELECT count(*)::int n FROM books WHERE "ownerId" IN (SELECT id FROM _del_users)`))
        .rows[0].n
    );
    if (n) orphanNotes.push(`${n} book(s) move to ${target.email}`);
  }
  if (!del && has('products')) {
    const n = Number(
      (
        await q(
          `SELECT count(*)::int n FROM products WHERE "ownerId" IN (SELECT id FROM _del_users)`
        )
      ).rows[0].n
    );
    if (n) orphanNotes.push(`${n} product(s) move to ${target.email}`);
  }
  if (!del && has('bundles')) {
    const n = Number(
      (
        await q(
          `SELECT count(*)::int n FROM bundles WHERE "instructorId" IN (SELECT id FROM _del_profiles)`
        )
      ).rows[0].n
    );
    if (n)
      orphanNotes.push(
        `${n} bundle(s) will point to a deleted instructor (use --content=delete to remove them)`
      );
  }

  const before = {};
  for (const table of [...existing].sort()) before[table] = await count(`"${table}"`);

  // ---------- deletes, children before parents
  await step(
    'payout items',
    ['payout_items'],
    `DELETE FROM payout_items WHERE "payoutId" IN (SELECT id FROM _del_payouts) OR "earningId" IN (SELECT id FROM _del_fin)`
  );
  await step(
    'payouts',
    ['payouts'],
    `DELETE FROM payouts WHERE id IN (SELECT id FROM _del_payouts)`
  );
  if (has('financial_entries')) {
    await q(
      `UPDATE financial_entries SET "reversalOfId" = NULL WHERE id IN (SELECT id FROM _del_fin)`
    );
  }
  await step(
    'financial entries',
    ['financial_entries'],
    `DELETE FROM financial_entries WHERE id IN (SELECT id FROM _del_fin)`
  );
  await step(
    'payment transactions',
    ['payment_transactions'],
    `DELETE FROM payment_transactions WHERE id IN (SELECT id FROM _del_payments)`
  );
  await step(
    'coupon redemptions (by user)',
    ['coupon_redemptions'],
    `DELETE FROM coupon_redemptions WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'orders (+ items, redemptions)',
    ['orders'],
    `DELETE FROM orders WHERE id IN (SELECT id FROM _del_orders)`
  );
  await step(
    'shipping addresses',
    ['shipping_addresses', 'orders'],
    `DELETE FROM shipping_addresses s WHERE s.id IN (SELECT id FROM _del_shipping)
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE o."shippingAddressId" = s.id)`
  );

  await step(
    'enrollments (+ certificates)',
    ['enrollments'],
    `DELETE FROM enrollments WHERE "userId" IN (SELECT id FROM _act_users) OR "courseId" IN (SELECT id FROM _del_courses)`
  );
  await step(
    'lesson progress',
    ['lesson_progresses'],
    `DELETE FROM lesson_progresses WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'lesson notes',
    ['lesson_notes'],
    `DELETE FROM lesson_notes WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'quiz results',
    ['quiz_results'],
    `DELETE FROM quiz_results WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'assignment submissions',
    ['assignment_submissions'],
    `DELETE FROM assignment_submissions WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'assignment files',
    ['assignment_files'],
    `DELETE FROM assignment_files WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'reviews',
    ['reviews'],
    `DELETE FROM reviews WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'wishlists',
    ['wishlists'],
    `DELETE FROM wishlists WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'notifications',
    ['notifications'],
    `DELETE FROM notifications WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'points',
    ['points_entries'],
    `DELETE FROM points_entries WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'achievements',
    ['user_achievements'],
    `DELETE FROM user_achievements WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  // Promo-game prize coupons belong to the player: remove both.
  if (has('promo_game_plays', 'coupons')) {
    await q(`CREATE TEMP TABLE _del_promo_coupons ON COMMIT DROP AS
      SELECT "couponId" AS id FROM promo_game_plays WHERE "userId" IN (SELECT id FROM _act_users) AND "couponId" IS NOT NULL`);
  }
  await step(
    'promo game plays',
    ['promo_game_plays'],
    `DELETE FROM promo_game_plays WHERE "userId" IN (SELECT id FROM _act_users)`
  );
  await step(
    'coupons (prizes / owned by deleted users)',
    ['coupons'],
    `DELETE FROM coupons WHERE "ownerUserId" IN (SELECT id FROM _del_users)
        OR "instructorId" IN (SELECT id FROM _del_profiles)
        ${has('promo_game_plays') ? 'OR id IN (SELECT id FROM _del_promo_coupons)' : ''}`
  );

  // Things only the deleted users themselves own.
  await step(
    'lesson comments',
    ['lesson_comments'],
    `DELETE FROM lesson_comments WHERE "authorId" IN (SELECT id FROM _del_users)`
  );
  await step(
    'lesson discussions',
    ['lesson_discussions'],
    `DELETE FROM lesson_discussions WHERE "createdById" IN (SELECT id FROM _del_users)`
  );
  await step(
    'conversations with a deleted user',
    ['conversations', 'conversation_participants'],
    `DELETE FROM conversations c WHERE EXISTS (SELECT 1 FROM conversation_participants p
       WHERE p."conversationId" = c.id AND p."userId" IN (SELECT id FROM _del_users))`
  );
  await step(
    'messages',
    ['messages'],
    `DELETE FROM messages WHERE "senderId" IN (SELECT id FROM _del_users)`
  );
  await step(
    'audit logs',
    ['audit_logs'],
    `DELETE FROM audit_logs WHERE "userId" IN (SELECT id FROM _del_users)`
  );
  await step(
    'view logs',
    ['view_logs'],
    `DELETE FROM view_logs WHERE "viewerId" IN (SELECT id FROM _del_users)`
  );
  await step(
    'video upload jobs',
    ['video_upload_jobs'],
    `DELETE FROM video_upload_jobs WHERE "ownerUserId" IN (SELECT id FROM _del_users)`
  );

  // Content.
  if (del) {
    await step(
      'bundles',
      ['bundles'],
      `DELETE FROM bundles WHERE id IN (SELECT id FROM _del_bundles)`
    );
    await step(
      'product receipts',
      ['product_receipts'],
      `DELETE FROM product_receipts WHERE "productId" IN (SELECT id FROM _del_products)`
    );
    await step(
      'products',
      ['products'],
      `DELETE FROM products WHERE id IN (SELECT id FROM _del_products)`
    );
    await step('books', ['books'], `DELETE FROM books WHERE id IN (SELECT id FROM _del_books)`);
    await step(
      'courses (+ modules, lessons, quizzes)',
      ['courses'],
      `DELETE FROM courses WHERE id IN (SELECT id FROM _del_courses)`
    );
  } else {
    await step(
      `books reassigned to ${target.email}`,
      ['books'],
      `UPDATE books SET "ownerId" = $1 WHERE "ownerId" IN (SELECT id FROM _del_users)`,
      [targetId]
    );
    await step(
      `products reassigned to ${target.email}`,
      ['products'],
      `UPDATE products SET "ownerId" = $1 WHERE "ownerId" IN (SELECT id FROM _del_users)`,
      [targetId]
    );
  }

  // Finally the accounts (sessions, roles, profiles, payout methods cascade).
  const deletedUsers = await step(
    'USERS',
    ['users'],
    `DELETE FROM users WHERE id IN (SELECT id FROM _del_users)`
  );

  // ---------- refresh cached counters on what is left
  if (has('courses', 'enrollments', 'reviews')) {
    await q(`UPDATE courses c SET
        "enrollmentCount" = (SELECT count(*) FROM enrollments e WHERE e."courseId" = c.id),
        "reviewCount" = s.n, "ratingCount" = s.n, "ratingAverage" = s.avg
      FROM (SELECT c2.id, count(r.id) AS n, coalesce(round(avg(r.rating)::numeric, 1), 0) AS avg
              FROM courses c2 LEFT JOIN reviews r ON r."courseId" = c2.id AND r."deletedAt" IS NULL AND r.flagged = false
             GROUP BY c2.id) s
      WHERE s.id = c.id`);
  }
  if (has('books', 'reviews')) {
    await q(`UPDATE books b SET ratings = coalesce((SELECT round(avg(r.rating)::numeric, 1) FROM reviews r
               WHERE r."bookId" = b.id AND r."deletedAt" IS NULL AND r.flagged = false), 0)`);
  }
  await q(`UPDATE users u SET
      "enrollmentCount" = ${has('enrollments') ? `(SELECT count(*) FROM enrollments x WHERE x."userId" = u.id)` : '"enrollmentCount"'},
      "reviewCount" = ${has('reviews') ? `(SELECT count(*) FROM reviews x WHERE x."userId" = u.id)` : '"reviewCount"'},
      "paymentCount" = ${has('payment_transactions') ? `(SELECT count(*) FROM payment_transactions x WHERE x."userId" = u.id)` : '"paymentCount"'},
      "orderCount" = ${has('orders') ? `(SELECT count(*) FROM orders x WHERE x."userId" = u.id)` : '"orderCount"'},
      "notificationCount" = ${has('notifications') ? `(SELECT count(*) FROM notifications x WHERE x."userId" = u.id)` : '"notificationCount"'},
      "progressesCount" = ${has('lesson_progresses') ? `(SELECT count(*) FROM lesson_progresses x WHERE x."userId" = u.id)` : '"progressesCount"'},
      "wishlistsCount" = ${has('wishlists') ? `(SELECT count(*) FROM wishlists x WHERE x."userId" = u.id)` : '"wishlistsCount"'}`);

  // ---------- print
  console.log(`Keeping ${keptRows.length} account(s):`);
  for (const row of keptRows) console.log(`  ${row.admin ? 'ADMIN ' : 'kept  '} ${row.email}`);
  console.log(`\nDeleting ${delUsers} user account(s).`);
  if (args.list) {
    for (const row of preview.users)
      console.log(
        `  ${row.email}  [${row.roles}]  ${row.created.toISOString?.().slice(0, 10) ?? row.created}`
      );
    for (const kind of ['courses', 'books', 'products']) {
      if (preview[kind].length) {
        console.log(`\n${kind} to delete:`);
        for (const row of preview[kind]) console.log(`  ${row.title}  (${row.status})`);
      }
    }
  } else if (delUsers) {
    console.log('  (add --list to see every email)');
  }
  if (orphanNotes.length) {
    console.log('\nNotes:');
    for (const note of orphanNotes) console.log(`  - ${note}`);
  }

  console.log('\nRows removed per table (includes cascades):');
  const rowsAfter = [];
  for (const table of Object.keys(before)) {
    const diff = before[table] - (await count(`"${table}"`));
    if (diff) rowsAfter.push([table, diff]);
  }
  for (const [table, diff] of rowsAfter) console.log(`  ${table.padEnd(28)} ${diff}`);
  if (!rowsAfter.length) console.log('  (nothing)');

  if (!execute) {
    await q('ROLLBACK');
    console.log(`\nDRY RUN: rolled back, nothing was changed.`);
    console.log(
      `To apply exactly this: add --execute --confirm=${deletedUsers} (with the same other options).`
    );
    return;
  }
  if (deletedUsers !== confirm) {
    await q('ROLLBACK');
    throw new Error(
      `--confirm=${confirm} but ${deletedUsers} users would be deleted. Data changed? Rolled back; run the dry run again.`
    );
  }
  await q('COMMIT');
  console.log(`\nDONE: committed. ${deletedUsers} user(s) deleted.`);
  console.log(
    'Clear the Redis cache (or restart the API) so cached course lists and counts refresh.'
  );
};

main()
  .catch(async error => {
    try {
      await q('ROLLBACK');
    } catch {
      /* not in a transaction */
    }
    console.error(`\nFAILED, nothing changed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => client.end());
