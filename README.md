# Restaurant Management System (Restaurant MGM)

A complete restaurant system for Cambodia: tables, orders, kitchen display, billing in USD and KHR, stock, staff, payroll and reports.

**Group SV_15, SETEC Institute, MIS Year 3, System Analysis:** Von Phanuth, Wath Savin, Chea Kimky, Vann Borey, Sok Somnang

Built from *Restaurant_Management_System_Analysis.pdf* and *Restaurant_MGM_Normalization.pdf*. The database design is explained in [docs/DATABASE.md](docs/DATABASE.md).

## Start

You need Docker Desktop.

```bash
cp .env.example .env        # then set POSTGRES_PASSWORD (letters and digits)
docker compose up -d --build --wait
```

Open <http://localhost:8080>. Tables and sample data are created automatically on the first start.

| Address | For |
|---|---|
| `/` | Staff sign-in |
| `/order-online` | Takeaway and delivery orders |
| `/reserve` | Table booking |
| `/account` | Customer account and history |
| `/menu/<code>` | QR menu. Print the codes from Tables, "Table QR cards" |

## Demo accounts

These exist only when `SEED_DEMO=true`. They are public, so change them before other people can reach the system.

| Role | Username | Password | PIN |
|---|---|---|---|
| Admin / Owner | `admin` | `Admin@2026` | `900100` |
| Manager (approves by PIN) | `manager` | `Manager@2026` | `2580` |
| Cashier | `cashier` | `Cashier@2026` | `3690` |
| Waiter | `waiter`, `waiter2` | `Waiter@2026` | `1470`, `1590` |
| Chef | `chef`, `bar` | `Chef@2026` | `4560`, `7410` |
| Customer | `012345678` | `Customer@2026` | none |

## A five-minute demo

1. **Waiter:** Tables, choose T01, seat guests, add Fish Amok and Fried Rice, send to the kitchen.
2. **Chef** (a second browser): Start, then Ready. The waiter is alerted.
3. **Waiter:** mark it Served. Try to remove a sent item: it asks for the manager PIN `2580`.
4. **Cashier:** open a shift, choose the table, calculate and issue the bill, pay $50 cash. Change is shown in USD and KHR.
5. **Waiter:** the table is now Cleaning. Confirm it is ready.
6. **Admin:** see the sale on the Dashboard, in Reports and in the audit log.

## Business rules

| Topic | Rule |
|---|---|
| Tax and service | Service charge on dine-in food after discount. VAT on food, service, room and delivery charges. Rates are in Settings |
| Riel | Daily rate in Settings. Rounded to 100 KHR. Each bill keeps the rate it was issued with |
| Cash change | Whole dollars in USD, the rest in KHR, or riel only |
| Mobile payments | The cashier confirms after seeing the money in the restaurant's bank app. A bank reference works only once |
| Approval by manager PIN | Removing sent items, cancelling sent orders, voiding bills, refunds, manual discounts above 10% |
| Stock | Deducted by recipe when an order is sent, earliest expiry first. Items sell out automatically |
| Reservations | Double booking is blocked by the database. No-show after 15 minutes |
| Promotions | The best single offer applies, plus any marked as stackable |
| Payroll | Base + overtime + bonus + tips − deductions, from attendance. 26-day month, 8-hour day |
| Security | Scrypt-hashed passwords and PINs, 15-minute lock after 5 failures, idle sign-out, append-only audit log |

## Limits to know about

- **Payments are not connected to a bank.** The KHQR code follows the EMVCo format but has not been certified by Bakong. Without a Bakong account in Settings it is a demo code. Test with a small amount before real use.
- **Tax, NSSF and payroll rates are settings, not advice.** Confirm them with GDT, NSSF or an accountant. Salary tax and input VAT are not calculated.
- **Telegram is optional** and sends owner alerts and the End of Day report to one chat. Reservation reminders tell staff to contact the guest.
- **Grab, Nham24, Telegram and Facebook orders** are entered by staff with their source. There is no automatic link to those platforms.
- **One branch.** The schema has a branch table, but there are no branch-level prices or stock.
- **Reservation deposits** are recorded and can be used to pay the bill. Receiving the deposit is not added to a cash drawer.

## Use on tablets and phones

Change all demo passwords and PINs, set `APP_BIND=0.0.0.0` in `.env`, run `docker compose up -d`, and open `http://<computer address>:8080`. For use outside a trusted network, put it behind HTTPS and set `COOKIE_SECURE=true`.

## Real use instead of demo

Set `SEED_DEMO=false` and `INITIAL_ADMIN_PASSWORD` before the **first** start. You get an empty system with one `admin` account.

## Commands

```bash
docker compose ps                              # status
docker compose logs -f app                     # logs
docker compose exec app npm run db:migrate     # apply new migrations (also runs at start)
docker compose exec app npm run db:seed        # add demo data if there is none
docker compose down                            # stop, keep data
```

### Checks

```bash
npm ci
npm run typecheck && npm run lint && npm test && npm run build
```

The smoke test creates orders, so run it on a throwaway copy. In Git Bash:

```bash
APP_PORT=8091 DB_PORT=5491 docker compose -p rmgm-smoke up -d --build --wait
npm run smoke -- http://localhost:8091
docker compose -p rmgm-smoke down -v
```

### Backup and restore

The `backup` service saves the database every day and keeps 14 days. Copy backups to another device as well.

```bash
docker compose exec backup ls -l /backups
docker compose stop app
docker compose exec backup sh -c 'pg_restore --clean --if-exists -d "$PGDATABASE" /backups/FILE.dump'
docker compose start app
```

## Structure

```
client/             React web app
server/src/         Fastify API: routes/, business rules (money, billing, stock, orders), jobs, seed
server/migrations/  Numbered SQL files, each applied once
scripts/smoke.mjs   End-to-end checks
```

Ports: web 8080, PostgreSQL 5434 (this computer only). 27017 and 1521 are not used.
