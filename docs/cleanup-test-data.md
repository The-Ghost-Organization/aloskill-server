# Remove test users and test data

`scripts/cleanup-test-data.mjs` deletes every account that is **not an ADMIN**
(plus anything you list with `--keep`) and all of their data, in one transaction.
It refuses to run if no ADMIN account exists.

## 1. Back up first

```bash
pg_dump "$DATABASE_URL" -Fc -f aloskill-backup-$(date +%F).dump
# restore if needed:  pg_restore --clean --if-exists -d "$DATABASE_URL" aloskill-backup-YYYY-MM-DD.dump
```

In Coolify you can also use the Postgres resource → Backups → "Backup now".

## 2. Dry run (changes nothing)

```bash
npm run db:cleanup-test-data -- --list
```

It runs every delete, prints what would go, then rolls back. Check:

- **Keeping**: every admin is listed. Add real non-admin accounts with
  `--keep=a@x.com,b@y.com`.
- **Deleting**: the user list (with `--list`) and rows per table.
- **Notes**: what happens to courses, books, products and bundles of deleted instructors.

### Content made by deleted instructors

| Option | Courses | Books / products | Bundles |
| --- | --- | --- | --- |
| `--content=keep` (default) | stay, without that instructor | move to an admin (`--reassign-to=email`, default: oldest admin) | stay |
| `--content=delete` | deleted with modules, lessons, quizzes, enrollments, orders | deleted | deleted |

`--include-admin-activity` also clears the admins' own test orders, payments,
enrollments, progress, quiz results, reviews, wishlists, notes, points, promo plays
and notifications. The admin accounts stay.

## 3. Apply

Run the same command with `--execute --confirm=N`, where N is the user count the
dry run printed. If the count no longer matches, nothing is committed.

```bash
npm run db:cleanup-test-data -- --content=delete --execute --confirm=42
```

Then restart the API (or flush Redis) so cached course lists refresh.

## What is removed for each deleted user

Account, sessions, refresh tokens, roles, student/instructor profile, payout methods,
orders (+ items, coupon redemptions, shipping addresses), payments, financial entries
(+ reversals), payouts and payout items, enrollments (+ certificates), lesson progress,
notes, quiz results, assignment submissions/files, reviews, wishlists, notifications,
points, achievements, promo-game plays and their prize coupons, coupons they own,
lesson discussions and comments, conversations they were in, audit logs, view logs,
video upload jobs. Counters on remaining courses, books and users are recomputed.

Not touched: files in storage (avatars, videos, book files), platform settings,
categories, admin-created coupons and content.
