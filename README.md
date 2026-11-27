# Dash Logistics Performance Dashboard

A local-first, interactive logistics dashboard built from the supplied October 2026 and November 2026 order exports, the weekly performance workbook, and the branch reference workbook.

## 1. Run locally

**Windows:** double-click `run_dashboard.bat` (Python 3.10+ required), or open PowerShell in this folder and run:

```powershell
py -3 server.py --host 127.0.0.1 --port 8000
```

**macOS / Linux:**

```bash
python3 server.py --host 127.0.0.1 --port 8000
```

Then open <http://127.0.0.1:8000> in your browser. The application is served by the Python backend; do not open `index.html` as a file.

No `pip install` or Node dependency install is required. The server uses Python's standard library and SQLite.

## 2. First login and accounts

The initial local database creates two temporary accounts:

| Role | Username | Temporary password |
|---|---|---|
| Admin | `admin` | `Admin123!Change` |
| Review | `reviewer` | `Review123!Only` |

After the credentials are accepted, the workspace appears immediately and the 213,920-order history loads in the background. On first sign-in, a password-change window appears; enter the temporary password again as the current password, then choose and confirm a new password of at least 10 characters. Do not reuse these temporary credentials after setup. If you changed the temporary password and no longer know it, stop the server and run `reset_admin_password.bat`; enter the account name (admin or reviewer) and choose a new temporary password. This utility updates the existing SQLite database without deleting orders.

An Admin can create additional Admin or Review accounts from **Admin & Setup → Users**. Review accounts can inspect dashboard pages, filters, comparisons and Excel exports, but cannot upload files, edit mappings, create users or change settings. The app uses separate role checks on the backend, not only hidden interface buttons.

## 3. Data already loaded

`data/logistics.sqlite3` is the active database. `data/orders.ndjson.gz` is the sanitized, portable seed/cache used to initialize or refresh the browser's analytical dataset. Both contain operational order data only; customer names, phone numbers, addresses, OTPs, tracking links, customer/driver GPS, payment amounts and payment details have been excluded.

The first load contains **213,920 unique orders** after matching blank-`ext_id` aliases to ext-ID orders and creating deterministic fallback identifiers for the remaining blank IDs. The source files contain 213,935 rows in total. The November export includes records through **26 November 2026**, so the imported date range is 1 October–26 November 2026 rather than stopping on the 25th.

## 4. Upload future CSV files

Sign in as Admin. Open **Data & Uploads** or use the Upload button. You can choose multiple CSV files; the interface uploads them in sequence and refreshes the analysis when complete.

- `ext_id` is the preferred unique key.
- Re-uploading an existing `ext_id` updates that order instead of adding a second copy.
- Duplicates within one uploaded file are skipped.
- When `ext_id` is blank, the backend uses a stable fallback based on order ID, creation date/time, and branch. `order_id` alone is not unique in this history.
- Existing historical orders are preserved. Imports are upserts, not replacements.
- Date and hour selections use only `createdAtDate` and `createdAtTime`. Delivery-stage timestamps and durations do not change which time window an order belongs to.

The current CSV parser accepts comma, semicolon, tab or pipe-separated exports and common aliases for the key columns. Creation date and creation time are mandatory. A file without a usable `ext_id` or `order_id` is rejected rather than silently loaded without deduplication.

## 5. Weekly report rules and validation

The weekly workbook uses an operational report day of **07:00 inclusive through 04:00 the following calendar day**, with the 04:00–06:59 interval excluded. This is intentionally separate from the global creation-date and creation-hour filters.

The initial imported dataset reproduces the weekly report's headline sample (12–18 November 2026): 18,466 orders, 17,737 delivered, average trip/delivery duration about 35.78 minutes, and on-time SLA rate about 66.36%. The report's SLA targets are 40 minutes for Panda, Danube and Othaim, with a 30-minute default. Driver-name prefixes are used to infer delivery companies; C-prefixed driver groups map to Captain Hub, and the mappings can be maintained by an Admin.

The supplied weekly workbook has ten analytical sheets plus one backup-data sheet; the Weekly Report section represents the ten analysis tabs and the backup daily / branch-wait details. The CSV exports do not contain a transfer status in the current historical data, so transferred orders remain zero until a future export includes a recognized transfer status.

## 6. Dynamic setup and custom analysis

New brand, company, branch and driver values are discovered from imported orders and added to filter/entity choices automatically. Admin settings allow you to:

- map a driver username prefix to a company name;
- map a provider field value to a company name;
- add a branch, city, region and optional branch/store code alias;
- add a source brand alias and a canonical display name;
- set each brand's SLA target in minutes;
- save multi-selection custom groups for later reuse.

The supplied `data/company-rules.json` starts with mappings detected from the CSV history and weekly workbook. Any new or uncertain abbreviation can be corrected in Admin. The branch directory is initialized from the provided branch workbook and weekly report. The branch workbook provides branch/city references but does not include GPS coordinates, so the dashboard does not fabricate map pins.

Custom Analysis lets you select multiple brands, companies, branches and statuses together; choose a grouping dimension; show or hide metrics; compare two entities; and save named selection groups (Admin only). The report builder lets you choose a date range, creation-hour window, dimensions and export columns before generating an Excel workbook.

## 7. Backups and privacy

To back up the local project, stop the server and copy the `data/` folder (especially `logistics.sqlite3`) to a secure location. Never email or publicly expose the database file. The original raw exports are not included in the release package; the packaged database and seed have been sanitized.

This local prototype stores data on the computer/server where `server.py` runs. Other users can share the same database only when they connect to the same hosted server. The Review role is not a cloud identity provider; all accounts live in this SQLite database.

## 8. Deploy to a hosted website

For shared use across locations, deploy the app to a private VM or container host:

1. Install Python 3.10+ and copy the project folder to the host.
2. Keep the SQLite database on persistent encrypted disk, or move data and users to PostgreSQL for multi-instance/high-write deployments.
3. Run the backend bound to `127.0.0.1` behind a reverse proxy (for example Nginx or Caddy).
4. Configure HTTPS/TLS, secure cookies, firewall rules, backups, monitoring and a private DNS/identity policy. Do not expose the development HTTP server directly to the public internet.
5. Set strong individual passwords and create named Admin/Review accounts.
6. For very large exports or multi-million-order histories, move CSV ingestion to streaming uploads and push dashboard aggregations into SQL rather than transferring the entire history to each browser.

Example service command on the host:

```bash
python3 server.py --host 127.0.0.1 --port 8000
```

The current backend is a functional single-host prototype, not a hardened public SaaS deployment. It uses a 200 MB per-upload request limit and loads the sanitized order cache into the browser for interactive client-side analysis. SQLite is suitable for this single-host usage pattern; PostgreSQL and server-side aggregate endpoints are recommended before scaling to multiple app instances or millions of orders.

## 9. Project layout

- `index.html`, `styles.css`, `app.js`, `analytics.js`: dashboard interface and analysis.
- `favicon.svg`: Dash Logistics browser tab icon and compact D arrow mark.
- `reset_admin_password.bat`, `reset_admin_password.py`: safely reset a local user password without deleting the database.
- `server.py`: authenticated HTTP API, role enforcement, CSV imports, SQLite, Excel export.
- `data/logistics.sqlite3`: preloaded operational database.
- `data/orders.ndjson.gz`: sanitized seed and browser cache.
- `data/company-rules.json`, `data/branch-directory.json`: editable initial mappings.
- `data/manifest.json`: source-file and quality report.
- `tests/`: repeatable data and backend regression checks.
- `build_seed.py`: utility to rebuild the sanitized seed if original CSVs are placed in `source-data/`.

## 10. Run tests

```bash
node tests/test_analytics.mjs
python3 tests/test_backend.py
```

The tests verify the weekly reference totals, report-day boundaries, creation-time filtering, period comparison semantics, CSV upsert/duplicate handling, dynamic new entities, reviewer restrictions and Excel workbook integrity.


## Sign-in troubleshooting

- Use the dashboard URL `http://127.0.0.1:8000`; do not double-click `index.html`.
- Keep the `run_dashboard.bat` console window open while using the dashboard.
- If an older server is already running on port 8000, close its console window before starting this updated release. Then refresh the browser with `Ctrl+F5` so it downloads the updated login code and brand assets.
- Initial credentials in the delivered database are `admin` / `Admin123!Change` and `reviewer` / `Review123!Only`; password matching is case-sensitive.
- If the password was changed previously and is no longer known, stop the server and run `reset_admin_password.bat`. Choose the username and enter a new temporary password twice. This resets only the selected account password and does not erase orders or mappings.
- The current sign-in flow reveals the dashboard as soon as the server authenticates the account; the historical order cache is downloaded asynchronously and its progress appears in the top status line.
#   D a s h - L o g i s t i c s  
 