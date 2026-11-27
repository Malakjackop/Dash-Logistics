# Validation record

## Source data loaded
- October export: 136,131 rows read; 136,131 unique orders stored.
- November export: 77,804 rows read; 77,789 unique orders stored; 15 blank-`ext_id` rows were linked to matching existing orders.
- Total: 213,920 unique stored orders; 10 use deterministic fallback identifiers because the source row has no `ext_id`; no duplicate populated `ext_id` values were found across the source files.
- Detected date range: 2026-10-01 through 2026-11-26. The November file contains data through November 26, not just November 25.
- No customer names, phone numbers, addresses, OTPs, tracking URLs, GPS positions, or payment values are stored in the operational order table or sanitized order cache.

## Weekly reference reconciliation (12–18 November 2026)
- Orders: 18,466
- Delivered: 17,737
- Average trip duration: 35.7809 minutes
- On-time SLA: 66.3641%
- Domino's orders: 2,806; rejected: 117
- Operational report day: 07:00 inclusive to 04:00 next calendar day exclusive

## Automated tests
- `node tests/test_analytics.mjs` — passed. Includes operational-day edges, creation-time-only filtering, percentage-point rate comparison, and longer delivery time marked as deterioration.
- `python tests/test_backend.py` — passed. Includes upload, duplicate suppression, ext-ID upsert, dynamic brand/company/branch discovery, Admin/Review restrictions, and Excel workbook ZIP integrity.
- Actual preloaded backend smoke test — passed. Login, bootstrap, 213,920 order count, entity dimensions, quality counters and company/branch mappings were checked through the HTTP API.
- Browser UI test — direct navigation to the local server was blocked by the execution environment (`ERR_BLOCKED_BY_ADMINISTRATOR`), so a live visual browser test could not be completed in this run. JavaScript syntax checks passed; the live app should be opened once on the user's computer after launch.

## Current data-quality notes
- 3 orders lack a brand.
- 2,952 orders have no derived delivery-company assignment; these remain unassigned rather than being falsely attributed.
- 21 negative duration values are retained and flagged for review; 8,798 trip-duration values are missing, so those orders are excluded from average trip-duration calculations.
- 6 Domino's directory rows have a code and city/region but no source store name; the UI labels those as `code - Unnamed store` rather than showing an Excel error.
- Branch reference data does not provide GPS coordinates, so the app does not invent map locations.


## Sign-in and Dash Logistics branding update

- Verified the shipped SQLite database password hashes match the displayed initial admin and reviewer credentials.
- Changed the first-login flow so that after `/api/login` and `/api/bootstrap` succeed, the authenticated workspace becomes visible immediately; the 213k+ order cache loads asynchronously and reports progress in the top bar.
- Added `favicon.svg`, HTML title, metadata, and the Dash Logistics wordmark/tagline.
- The supplied image logo was not present in the mounted uploads at this step, so the project currently uses a custom temporary D/forward-arrow vector mark; replace it with the original logo file once supplied.

- Authenticated HTTP smoke test against a copy of the shipped SQLite database — passed: HTML returned 200, `/favicon.svg` returned 200 with SVG content type, admin login returned 200, and authenticated bootstrap reported 213,920 orders.
- Browser navigation test attempt — environment blocked localhost navigation, so no claim is made that a full Chromium test of the updated live screen passed.
