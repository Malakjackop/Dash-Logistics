#!/usr/bin/env python3
"""Build a privacy-preserving, compact seed dataset from the uploaded exports.

Only operational fields are retained. Customer names, phone numbers, addresses,
GPS coordinates, OTPs, tracking links, tokens, payment and financial details are
intentionally excluded.
"""
from __future__ import annotations
import csv, datetime as dt, gzip, hashlib, json, os, re, statistics, zipfile
from collections import Counter, defaultdict
from pathlib import Path
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "source-data"
OUT = ROOT / "data"
OUT.mkdir(exist_ok=True)
CSV_FILES = [SRC / "Oct_Data.csv", SRC / "Nov_Data.csv"]
XLSX = SRC / "Weekly_Delivery_Performance_Nov12-18_2026_EN.xlsx"
BRANCH_XLSX = SRC / "Branch.xlsx"

DURATION_FIELDS = [
    "unassigned_duration", "to_pickup_duration", "at_pickup_duration",
    "picked_up_duration", "in_delivery_duration", "at_delivery_duration", "trip_duration"
]
MILESTONE_STAGES = ["unassigned", "accepted", "to_pickup", "at_pickup", "picked_up", "in_delivery", "at_delivery", "delivered", "cancelled"]


def norm(s: str | None) -> str:
    return re.sub(r"\s+", " ", (s or "").strip()).casefold()


def canonical_brand(b: str) -> str:
    x = (b or "").strip()
    if x.casefold() == "nashxpanda": return "Panda"
    if x.casefold() == "nashxdominos": return "Domino's Pizza"
    return x


def parse_dt(row: dict) -> dt.datetime | None:
    date = (row.get("createdAtDate") or "").strip()
    time = (row.get("createdAtTime") or "").strip()
    try:
        return dt.datetime.strptime(date + " " + time, "%d-%m-%Y %H:%M:%S")
    except ValueError:
        try:
            return dt.datetime.strptime(date + " " + time, "%d-%m-%Y %H:%M")
        except ValueError:
            return None


def load_report_maps():
    ns = {
        "m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
        "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    }
    with zipfile.ZipFile(XLSX) as z:
        workbook = ET.fromstring(z.read("xl/workbook.xml"))
        rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
        relmap = {x.attrib["Id"]: x.attrib["Target"] for x in rels}
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            root = ET.fromstring(z.read("xl/sharedStrings.xml"))
            shared = ["".join(t.text or "" for t in si.findall(".//m:t", ns)) for si in root.findall("m:si", ns)]
        sheet = next(x for x in workbook.findall("m:sheets/m:sheet", ns) if x.attrib["name"] == "Branches")
        target = relmap[sheet.attrib["{" + ns["r"] + "}id"]].lstrip("/")
        if not target.startswith("xl/"): target = "xl/" + target
        root = ET.fromstring(z.read(target))
        branch_rows = []
        for row in root.findall("m:sheetData/m:row", ns):
            if int(row.attrib["r"]) < 5: continue
            cells = {}
            for c in row.findall("m:c", ns):
                col = re.sub(r"\d", "", c.attrib.get("r", ""))
                typ = c.attrib.get("t")
                v = c.find("m:v", ns)
                if typ == "s" and v is not None: value = shared[int(v.text)]
                elif typ == "inlineStr": value = "".join(t.text or "" for t in c.findall(".//m:t", ns))
                else: value = v.text if v is not None else ""
                if value != "": cells[col] = value
            brand, branch, city = cells.get("B"), cells.get("C"), cells.get("D")
            if not brand or not branch or not city: continue
            brand = canonical_brand(brand)
            record = {
                "brand": brand,
                "branch": branch.strip(),
                "city": city.strip(),
                "regionCode": cells.get("E", "").strip(),
                "region": cells.get("F", "").strip(),
            }
            branch_rows.append(record)
    exact = {}
    code = {}
    for r in branch_rows:
        exact[(norm(r["brand"]), norm(r["branch"]))] = r
        # Domino's branches are keyed by store code in the export; preserve the
        # report's human-readable branch label in the dashboard.
        m = re.search(r"\b(\d{5})\b", r["branch"])
        if m:
            code[(norm(r["brand"]), m.group(1))] = r
    return branch_rows, exact, code


branch_rows, branch_exact, branch_code = load_report_maps()


def load_branch_workbook():
    """Read branch master: pickup-name -> city and Domino's store code directory."""
    ns = {
        "m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
        "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    }
    with zipfile.ZipFile(BRANCH_XLSX) as z:
        workbook = ET.fromstring(z.read("xl/workbook.xml"))
        rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
        relmap = {x.attrib["Id"]: x.attrib["Target"] for x in rels}
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            root = ET.fromstring(z.read("xl/sharedStrings.xml"))
            shared = ["".join(t.text or "" for t in si.findall(".//m:t", ns)) for si in root.findall("m:si", ns)]
        sheets = {}
        for sheet in workbook.findall("m:sheets/m:sheet", ns):
            target = relmap[sheet.attrib["{" + ns["r"] + "}id"]].lstrip("/")
            if not target.startswith("xl/"): target = "xl/" + target
            root = ET.fromstring(z.read(target))
            rows = []
            for row in root.findall("m:sheetData/m:row", ns):
                cells = {}
                for c in row.findall("m:c", ns):
                    col = re.sub(r"\d", "", c.attrib.get("r", ""))
                    typ = c.attrib.get("t")
                    v = c.find("m:v", ns)
                    if typ == "s" and v is not None: value = shared[int(v.text)]
                    elif typ == "inlineStr": value = "".join(t.text or "" for t in c.findall(".//m:t", ns))
                    else: value = v.text if v is not None else ""
                    cells[col] = value
                rows.append(cells)
            sheets[sheet.attrib["name"]] = rows
    pickup_city_counts = defaultdict(Counter)
    pickup_display = {}
    for r in sheets.get("Total", [])[1:]:
        name = (r.get("A") or "").strip(); city = (r.get("B") or "").strip()
        if name and city:
            key = norm(name)
            pickup_display.setdefault(key, name)
            pickup_city_counts[key][city] += 1
    pickup_city = {key: counts.most_common(1)[0][0] for key, counts in pickup_city_counts.items()}
    pickup_directory = []
    for key, counts in pickup_city_counts.items():
        pickup_directory.append({"brand": "", "branch": pickup_display[key], "city": counts.most_common(1)[0][0], "aliases": [pickup_display[key]], "source": "Branch.xlsx / Total"})
    dominos = []
    for r in sheets.get("Dominos", [])[1:]:
        code = (r.get("A") or "").strip(); city = (r.get("B") or "").strip()
        name = (r.get("C") or "").strip(); branch = (r.get("D") or "").strip()
        region = (r.get("E") or "").strip(); region_code = (r.get("F") or "").strip()
        if code and branch:
            dominos.append({"brand": "Domino's Pizza", "branch": branch, "city": city,
                            "region": region, "regionCode": region_code, "storeCode": code,
                            "storeName": name, "aliases": [code, name, branch], "source": "Branch.xlsx / Dominos"})
    return pickup_city, pickup_directory, dominos, len(sheets.get("Total", [])) - 1, len(sheets.get("Dominos", [])) - 1


pickup_city_map, pickup_directory, dominos_directory, pickup_rows_read, dominos_rows_read = load_branch_workbook()

# First pass: detect cross-file IDs, driver prefixes and providers before import.
valid_by_fingerprint = defaultdict(list)
source_stats = {}
all_ext_ids = set()
cross_file_ext_duplicates = 0
prefix_counts = Counter()
provider_counts = Counter()
for path in CSV_FILES:
    rows = 0; missing_ext = 0; dates = []; statuses = Counter(); ext_ids = set(); ext_duplicates = 0
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        headers = reader.fieldnames or []
        for row in reader:
            rows += 1
            eid = (row.get("ext_id") or "").strip()
            if not eid:
                missing_ext += 1
            else:
                if eid in ext_ids: ext_duplicates += 1
                if eid in all_ext_ids: cross_file_ext_duplicates += 1
                all_ext_ids.add(eid)
                ext_ids.add(eid)
                created = parse_dt(row)
                oid = (row.get("order_id") or "").strip()
                branch = norm(row.get("pickup_name"))
                if created and oid:
                    fp = (oid, created.date().isoformat(), branch)
                    valid_by_fingerprint[fp].append((created, eid))
            driver_name = (row.get("driver") or "").strip()
            provider_name = (row.get("third_party_logistics") or "").strip()
            prefix_match = re.match(r"^([A-Za-z]+)-", driver_name)
            if prefix_match: prefix_counts[prefix_match.group(1).upper()] += 1
            if provider_name: provider_counts[provider_name] += 1
            created = parse_dt(row)
            if created: dates.append(created.date().isoformat())
            statuses[(row.get("status") or "").strip().lower()] += 1
    source_stats[path.name] = {
        "rowsRead": rows,
        "columns": len(headers),
        "headers": headers,
        "missingExtId": missing_ext,
        "duplicateExtIdRows": ext_duplicates,
        "distinctExtIds": len(ext_ids),
        "minCreatedDate": min(dates) if dates else None,
        "maxCreatedDate": max(dates) if dates else None,
        "statuses": dict(statuses),
    }


def derive_company(driver: str, provider: str) -> str:
    d = (driver or "").strip()
    if not d:
        return ""
    match = re.match(r"^([A-Za-z]+)-", d)
    if match:
        prefix = match.group(1).upper()
        return "Captain Hub" if prefix.startswith("C") else prefix
    return (provider or "").strip() or "Unmapped"


def parse_duration(value):
    if value is None: return None
    raw = str(value).strip().replace(",", "")
    if not raw: return None
    try:
        v = float(raw)
        if not (v == v and abs(v) != float("inf")): return None
        return round(v, 4)
    except ValueError:
        return None


def parse_milestone(row: dict, stage: str):
    date = (row.get(stage + "_timeDate") or "").strip()
    time = (row.get(stage + "_timeTime") or "").strip()
    if not date or not time: return None
    try:
        parsed = dt.datetime.strptime(date + " " + time, "%d-%m-%Y %H:%M:%S")
    except ValueError:
        try: parsed = dt.datetime.strptime(date + " " + time, "%d-%m-%Y %H:%M")
        except ValueError: return None
    return parsed.strftime("%Y-%m-%dT%H:%M:%S")


def branch_info(brand: str, raw_branch: str):
    b = (brand or "").strip(); name = (raw_branch or "").strip()
    found = branch_exact.get((norm(b), norm(name)))
    if not found:
        code = re.search(r"\b(\d{5})\b", name)
        if code:
            found = branch_code.get((norm(b), code.group(1)))
            if not found and norm(b) == norm("Domino's Pizza"):
                found = next((x for x in dominos_directory if x["storeCode"] == code.group(1)), None)
    if found:
        return found["branch"], found["city"], found.get("regionCode", ""), found.get("region", "")
    city = pickup_city_map.get(norm(name), "")
    return name, city, "", ""

# Create compact sanitized NDJSON, deduping exact repeated fallback IDs and
# matching exact timestamp/branch records without ext_id to their canonical ID.
manifest = {
    "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
    "sourceFiles": source_stats,
    "weeklyReference": {
        "file": XLSX.name,
        "from": "2026-11-12T07:00:00",
        "toExclusive": "2026-11-19T04:00:00",
        "reportDayRule": "07:00–04:00 next calendar day; 04:00–07:00 gap excluded",
        "brandSlaMinutes": {"Panda": 40, "Danube": 40, "Othaim": 40},
        "defaultSlaMinutes": 30,
        "brandAliases": {"NashXPanda": "Panda", "NashXDominos": "Domino's Pizza"},
        "deliveryCompanyRule": "Driver-name prefix; any alphabetic prefix beginning C maps to Captain Hub; otherwise provider name for non-prefixed drivers with a driver record",
        "branchCitySource": "Branches sheet in weekly report; unknown future branches remain Unmapped",
    },
    "privacy": {
        "excludedFields": ["customer_name", "customer_phone", "customer_address", "customer_latitude", "customer_longitude", "driver_latitude", "driver_longitude", "pickup_address", "pickup_latitude", "pickup_longitude", "tracking_link", "otp", "token", "pickup_phone", "amount", "payment_type", "paid"],
        "retainedFields": ["ext_id", "order_id", "status", "merchant", "third_party_logistics", "pickup_name", "driver", "createdAtDate", "createdAtTime", *[stage + "_timeDate" for stage in MILESTONE_STAGES], *[stage + "_timeTime" for stage in MILESTONE_STAGES], *DURATION_FIELDS],
    },
}

# Count all row fingerprints to match blank ext_id aliases to ext rows.
alias_skip = 0
fallback_seen = set()
row_key_seen = set()
unique_count = 0
source_lines = 0
missing_ext_retained = 0
company_missing = 0
brand_missing = 0
branch_missing = 0
creation_missing = 0
negative_durations = 0
malformed_durations = 0

seed_tmp = OUT / "orders.ndjson.gz"
with gzip.open(seed_tmp, "wt", encoding="utf-8", newline="\n", compresslevel=7) as out:
    for path in CSV_FILES:
        with path.open("r", encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            for row in reader:
                source_lines += 1
                eid = (row.get("ext_id") or "").strip()
                oid = (row.get("order_id") or "").strip()
                created = parse_dt(row)
                raw_branch = (row.get("pickup_name") or "").strip()
                # Only suppress blank-ID rows that align with a populated ext_id
                # row for the same order, branch and date to within 60 seconds.
                if not eid and oid and created:
                    fp = (oid, created.date().isoformat(), norm(raw_branch))
                    candidates = valid_by_fingerprint.get(fp, [])
                    if any(abs((created - t).total_seconds()) <= 60 for t, _ in candidates):
                        alias_skip += 1
                        continue
                if eid:
                    key = "E:" + eid
                elif oid:
                    # Use a stable fallback fingerprint only when ext_id is absent.
                    # order_id alone is not unique across the export history.
                    fp_text = "|".join([oid, created.date().isoformat() if created else "", created.strftime("%H:%M:%S") if created else "", norm(raw_branch)])
                    key = "O:" + hashlib.sha256(fp_text.encode("utf-8")).hexdigest()[:24]
                    missing_ext_retained += 1
                else:
                    # No stable ID at all: reject rather than silently inventing
                    # an order identifier that cannot be updated in future files.
                    continue
                if key in row_key_seen:
                    # Prefer the latest instance within the source data. In this
                    # export this path only applies to repeated empty-ext order IDs.
                    # Preserve one representative by skipping subsequent rows.
                    continue
                row_key_seen.add(key)
                brand = canonical_brand((row.get("merchant") or "").strip())
                branch, city, region_code, region = branch_info(brand, raw_branch)
                driver = (row.get("driver") or "").strip()
                provider = (row.get("third_party_logistics") or "").strip()
                company = derive_company(driver, provider)
                if not brand: brand_missing += 1
                if not company: company_missing += 1
                if not branch: branch_missing += 1
                if not created: creation_missing += 1
                durations = {}
                for col in DURATION_FIELDS:
                    val = parse_duration(row.get(col))
                    durations[col] = val
                    if val is not None and val < 0: negative_durations += 1
                    if (row.get(col) or "").strip() and val is None: malformed_durations += 1
                milestones = {stage: parse_milestone(row, stage) for stage in MILESTONE_STAGES}
                rec = {
                    "id": key,
                    "extId": eid,
                    "orderId": oid,
                    "date": created.date().isoformat() if created else "",
                    "time": created.strftime("%H:%M:%S") if created else "",
                    "minute": created.hour * 60 + created.minute if created else None,
                    "status": (row.get("status") or "").strip().lower(),
                    "brand": brand,
                    "company": company,
                    "provider": provider,
                    "branch": branch,
                    "branchRaw": raw_branch,
                    "city": city,
                    "regionCode": region_code,
                    "region": region,
                    "driver": driver,
                    "dur": durations,
                    "milestones": milestones,
                    "sourceFile": path.name,
                    "isDemo": False,
                }
                out.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")
                unique_count += 1

# Branch lookup metadata for all 219 report entries.
with (OUT / "branch-mapping.json").open("w", encoding="utf-8") as f:
    json.dump(branch_rows, f, ensure_ascii=False, separators=(",", ":"))

manifest.update({
    "rowsReadAcrossSources": source_lines,
    "uniqueOrdersInSeed": unique_count,
    "blankExtRowsRetained": missing_ext_retained,
    "blankExtAliasesLinkedToExtId": alias_skip,
    "fallbackDuplicateRowsSuppressed": source_lines - alias_skip - unique_count,
    "ordersWithoutBrand": brand_missing,
    "ordersWithoutDerivedCompany": company_missing,
    "ordersWithoutBranch": branch_missing,
    "ordersWithoutValidCreationTimestamp": creation_missing,
    "negativeDurationValues": negative_durations,
    "nonNumericDurationValues": malformed_durations,
    "branchMappings": len(branch_rows),
    "branchMasterPickupRows": pickup_rows_read,
    "branchMasterUniquePickupNames": len(pickup_directory),
    "dominosStoreRows": dominos_rows_read,
    "crossFileDuplicateExtIdRows": cross_file_ext_duplicates,
    "seedFile": "orders.ndjson.gz",
})
# Unified branch directory: weekly report mappings plus all names/cities from Branch.xlsx.
branch_directory = branch_rows + pickup_directory + dominos_directory
with (OUT / "branch-directory.json").open("w", encoding="utf-8") as f:
    json.dump(branch_directory, f, ensure_ascii=False, separators=(",", ":"))

# Editable company resolution table. The dashboard admin screen can change these
# mappings later; unknown future prefixes default to their own visible code.
company_rules = {
    "prefixAliases": {prefix: ("Captain Hub" if prefix.startswith("C") else prefix) for prefix in sorted(prefix_counts)},
    "providerAliases": {provider: provider for provider in sorted(provider_counts, key=str.casefold)},
    "prefixStartsWith": {"C": "Captain Hub"},
    "detectedPrefixes": dict(prefix_counts),
    "detectedProviders": dict(provider_counts),
    "reportCompanies": ["Captain Hub", "BF", "D", "AW", "ET", "SAA", "SM", "MB", "SDS", "Leo", "AH", "Fleetrun", "RA", "TR", "Delivp", "Tal", "DASH", "ZAID"],
}
with (OUT / "company-rules.json").open("w", encoding="utf-8") as f:
    json.dump(company_rules, f, ensure_ascii=False, indent=2)

with (OUT / "manifest.json").open("w", encoding="utf-8") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=2)
print(json.dumps({k: manifest[k] for k in ["rowsReadAcrossSources", "uniqueOrdersInSeed", "blankExtRowsRetained", "blankExtAliasesLinkedToExtId", "fallbackDuplicateRowsSuppressed", "ordersWithoutBrand", "ordersWithoutDerivedCompany", "ordersWithoutBranch", "ordersWithoutValidCreationTimestamp", "negativeDurationValues", "nonNumericDurationValues", "branchMappings", "branchMasterPickupRows", "branchMasterUniquePickupNames", "dominosStoreRows", "crossFileDuplicateExtIdRows"]}, indent=2))
for name, stats in source_stats.items():
    print(name, stats["rowsRead"], stats["columns"], stats["minCreatedDate"], stats["maxCreatedDate"], "missing ext", stats["missingExtId"], "dup ext", stats["duplicateExtIdRows"])
print('seed_bytes', seed_tmp.stat().st_size)
