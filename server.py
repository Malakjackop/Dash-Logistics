#!/usr/bin/env python3
"""Dash Logistics - local multi-user backend.

Standard-library-only HTTP + SQLite backend. Stores operational fields only;
customer PII, OTPs, tracking tokens, addresses and GPS are never persisted.
"""
from __future__ import annotations
import argparse, csv, datetime as dt, email, email.policy, gzip, hashlib, hmac, html, io, json, mimetypes, os, re, secrets, sqlite3, sys, tempfile, threading, time, zipfile
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs, unquote
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parent
DATA = ROOT / 'data'
DB_PATH = DATA / 'logistics.sqlite3'
SEED_PATH = DATA / 'orders.ndjson.gz'
MANIFEST_PATH = DATA / 'manifest.json'
COMPANY_RULES_PATH = DATA / 'company-rules.json'
BRANCH_DIRECTORY_PATH = DATA / 'branch-directory.json'
HOST = '127.0.0.1'
PORT = 8000
MAX_UPLOAD = 200 * 1024 * 1024
SESSION_HOURS = 12
DURATION_KEYS = ['unassigned_duration','to_pickup_duration','at_pickup_duration','picked_up_duration','in_delivery_duration','at_delivery_duration','trip_duration']
MILESTONE_KEYS = ['unassigned','accepted','to_pickup','at_pickup','picked_up','in_delivery','at_delivery','delivered','cancelled']
ORDER_COLUMNS = ['id','ext_id','order_id','order_date','created_time','minute','status','brand','company','provider','branch','branch_raw','city','region_code','region','driver','unassigned_duration','to_pickup_duration','at_pickup_duration','picked_up_duration','in_delivery_duration','at_delivery_duration','trip_duration','unassigned_at','accepted_at','to_pickup_at','at_pickup_at','picked_up_at','in_delivery_at','at_delivery_at','delivered_at','cancelled_at','source_file']
COLUMN_LABELS = {
 'order_date':'Creation date','created_time':'Creation time','status':'Status','brand':'Brand','company':'Delivery company','provider':'Provider field','branch':'Branch','city':'City','region_code':'Region code','region':'Region','driver':'Driver','order_id':'Order ID','ext_id':'External ID',
 'unassigned_duration':'Unassigned (min)','to_pickup_duration':'To pickup (min)','at_pickup_duration':'At pickup / wait (min)','picked_up_duration':'Pickup handoff (min)','in_delivery_duration':'In delivery (min)','at_delivery_duration':'At delivery (min)','trip_duration':'Total delivery time (min)','source_file':'Source file','minute':'Creation minute of day',
 'unassigned_at':'Unassigned at','accepted_at':'Accepted at','to_pickup_at':'To pickup at','at_pickup_at':'At pickup at','picked_up_at':'Picked up at','in_delivery_at':'In delivery at','at_delivery_at':'At delivery at','delivered_at':'Delivered at','cancelled_at':'Cancelled at'
}


def read_json(path, default):
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except Exception:
        return default

MANIFEST = read_json(MANIFEST_PATH, {})
DEFAULT_RULES = read_json(COMPANY_RULES_PATH, {'prefixAliases':{},'providerAliases':{},'prefixStartsWith':{'C':'Captain Hub'}})
DEFAULT_BRANCHES = read_json(BRANCH_DIRECTORY_PATH, [])


def now_iso(): return dt.datetime.now().astimezone().isoformat(timespec='seconds')

def norm(value): return re.sub(r'\s+', ' ', str(value or '').strip()).casefold()

def canonical_brand(value):
    s = str(value or '').strip()
    if s.casefold() == 'nashxpanda': return 'Panda'
    if s.casefold() == 'nashxdominos': return "Domino's Pizza"
    return s

def parse_date(value):
    s = str(value or '').strip()
    if not s: return None
    for fmt in ('%d-%m-%Y','%Y-%m-%d','%d/%m/%Y','%Y/%m/%d','%m/%d/%Y'):
        try: return dt.datetime.strptime(s, fmt).date().isoformat()
        except ValueError: pass
    try: return dt.date.fromisoformat(s[:10]).isoformat()
    except ValueError: return None

def parse_time(value):
    s = str(value or '').strip()
    m = re.match(r'^(\d{1,2}):(\d{2})(?::(\d{2}))?', s)
    if not m: return None, None
    h, mi, sec = int(m.group(1)), int(m.group(2)), int(m.group(3) or 0)
    if h > 23 or mi > 59 or sec > 59: return None, None
    return f'{h:02d}:{mi:02d}:{sec:02d}', h * 60 + mi

def parse_num(value):
    s = str(value or '').strip().replace(',', '')
    if not s: return None
    try:
        x = float(s)
        if x != x or abs(x) == float('inf'): return None
        return round(x, 4)
    except ValueError: return None

def driver_prefix(driver):
    m = re.match(r'^([A-Za-z]+)-', str(driver or '').strip())
    return m.group(1).upper() if m else ''

def fallback_order_id(order_id, date, created_time, branch_raw):
    # order_id repeats in the source history; include creation timestamp + branch.
    fingerprint = '|'.join([str(order_id or '').strip(), str(date or ''), str(created_time or ''), norm(branch_raw)])
    return 'O:' + hashlib.sha256(fingerprint.encode('utf-8')).hexdigest()[:24]

def derive_company(driver, provider, rules):
    d = str(driver or '').strip()
    if d:
        prefix = driver_prefix(d)
        if prefix:
            aliases = rules.get('prefixAliases', {})
            if prefix in aliases: return aliases[prefix]
            for starts, company in rules.get('prefixStartsWith', {}).items():
                if prefix.startswith(str(starts).upper()): return company
            return prefix
        provider = str(provider or '').strip()
        if provider:
            return rules.get('providerAliases', {}).get(provider, provider)
    return ''

def branch_indexes(directory):
    exact, codes, generic = {}, {}, {}
    for item in directory or []:
        brand = norm(item.get('brand'))
        name = item.get('branch') or item.get('storeCode') or item.get('storeName') or ''
        aliases = set([name] + list(item.get('aliases') or []))
        for alias in aliases:
            if not alias: continue
            k = (brand, norm(alias))
            exact[k] = item
            if not brand: generic[norm(alias)] = item
            m = re.search(r'\b(\d{5})\b', str(alias))
            if m: codes[(brand, m.group(1))] = item
    return exact, codes, generic

def resolve_branch(directory_idx, brand, raw):
    exact, codes, generic = directory_idx
    b, r = norm(brand), str(raw or '').strip()
    item = exact.get((b, norm(r))) or exact.get(('', norm(r))) or generic.get(norm(r))
    if not item:
        m = re.search(r'\b(\d{5})\b', r)
        if m: item = codes.get((b, m.group(1))) or codes.get(('', m.group(1)))
    if item:
        return (item.get('branch') or r, item.get('city') or '', item.get('regionCode') or '', item.get('region') or '')
    return (r, '', '', '')


def connect():
    conn = sqlite3.connect(DB_PATH, timeout=60)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA foreign_keys=ON')
    conn.execute('PRAGMA journal_mode=WAL')
    conn.execute('PRAGMA synchronous=NORMAL')
    conn.execute('PRAGMA cache_size=-64000')
    return conn

SCHEMA = '''
CREATE TABLE IF NOT EXISTS orders (
 id TEXT PRIMARY KEY, ext_id TEXT UNIQUE, order_id TEXT,
 order_date TEXT NOT NULL, created_time TEXT NOT NULL, minute INTEGER NOT NULL,
 status TEXT, brand TEXT, company TEXT, provider TEXT, branch TEXT, branch_raw TEXT,
 city TEXT, region_code TEXT, region TEXT, driver TEXT,
 unassigned_duration REAL, to_pickup_duration REAL, at_pickup_duration REAL,
 picked_up_duration REAL, in_delivery_duration REAL, at_delivery_duration REAL, trip_duration REAL,
 unassigned_at TEXT, accepted_at TEXT, to_pickup_at TEXT, at_pickup_at TEXT,
 picked_up_at TEXT, in_delivery_at TEXT, at_delivery_at TEXT, delivered_at TEXT, cancelled_at TEXT,
 source_file TEXT, imported_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_date_minute ON orders(order_date, minute);
CREATE INDEX IF NOT EXISTS idx_orders_brand ON orders(brand);
CREATE INDEX IF NOT EXISTS idx_orders_company ON orders(company);
CREATE INDEX IF NOT EXISTS idx_orders_branch ON orders(branch);
CREATE INDEX IF NOT EXISTS idx_orders_driver ON orders(driver);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_orderid ON orders(order_id);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE COLLATE NOCASE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','reviewer')), must_change INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS imports (id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT NOT NULL, imported_at TEXT NOT NULL, rows_read INTEGER NOT NULL, inserted INTEGER NOT NULL, updated INTEGER NOT NULL, duplicate_rows INTEGER NOT NULL, skipped INTEGER NOT NULL, warnings_json TEXT NOT NULL DEFAULT '[]', user TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, username TEXT NOT NULL, action TEXT NOT NULL, entity TEXT, details TEXT);
CREATE TABLE IF NOT EXISTS custom_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, definition TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL);
'''

def hash_password(password, salt=None):
    salt = salt or secrets.token_bytes(16)
    out = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), salt, 420_000)
    return f'pbkdf2_sha256$420000${salt.hex()}${out.hex()}'

def verify_password(password, encoded):
    try:
        algo, rounds, salt_hex, digest = encoded.split('$')
        if algo != 'pbkdf2_sha256': return False
        check = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), bytes.fromhex(salt_hex), int(rounds)).hex()
        return hmac.compare_digest(check, digest)
    except Exception: return False

def audit(conn, username, action, entity='', details=None):
    conn.execute('INSERT INTO audit_log(at,username,action,entity,details) VALUES(?,?,?,?,?)',
                 (now_iso(), username, action, entity, json.dumps(details or {}, ensure_ascii=False)))

def setting(conn, key, default=None):
    row = conn.execute('SELECT value FROM settings WHERE key=?', (key,)).fetchone()
    return json.loads(row['value']) if row else default

def save_setting(conn, key, value):
    conn.execute('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
                 (key, json.dumps(value, ensure_ascii=False), now_iso()))

def ensure_db():
    DATA.mkdir(exist_ok=True)
    conn = connect()
    conn.executescript(SCHEMA)
    existing_cols={r['name'] for r in conn.execute('PRAGMA table_info(orders)')}
    for col in ['unassigned_at','accepted_at','to_pickup_at','at_pickup_at','picked_up_at','in_delivery_at','at_delivery_at','delivered_at','cancelled_at']:
        if col not in existing_cols: conn.execute(f'ALTER TABLE orders ADD COLUMN {col} TEXT')
    for key, default in (
        ('companyRules', DEFAULT_RULES),
        ('branchDirectory', DEFAULT_BRANCHES),
        ('slaRules', MANIFEST.get('weeklyReference', {}).get('brandSlaMinutes', {'Panda':40,'Danube':40,'Othaim':40})),
        ('brandAliases', {'NashXPanda':'Panda','NashXDominos':"Domino's Pizza"}),
        ('customGroups', []),
    ):
        if conn.execute('SELECT 1 FROM settings WHERE key=?', (key,)).fetchone() is None:
            save_setting(conn, key, default)
    # Initial historical data is loaded once. Subsequent imports only upsert.
    existing = conn.execute('SELECT COUNT(*) AS n FROM orders').fetchone()['n']
    if existing == 0 and SEED_PATH.exists():
        print('Initializing SQLite from sanitized October + November seed…', flush=True)
        batch=[]
        with gzip.open(SEED_PATH, 'rt', encoding='utf-8') as f:
            for line in f:
                if not line.strip(): continue
                o=json.loads(line)
                d=o.get('dur') or {}
                batch.append((o['id'],o.get('extId') or None,o.get('orderId') or None,o['date'],o['time'],int(o['minute']),o.get('status',''),o.get('brand',''),o.get('company',''),o.get('provider',''),o.get('branch',''),o.get('branchRaw',''),o.get('city',''),o.get('regionCode',''),o.get('region',''),o.get('driver',''),*[d.get(k) for k in DURATION_KEYS],*[((o.get('milestones') or {}).get(k)) for k in MILESTONE_KEYS],o.get('sourceFile','initial seed'),now_iso()))
                if len(batch)>=5000:
                    conn.executemany('INSERT OR IGNORE INTO orders VALUES('+','.join('?' for _ in range(34))+')', batch)
                    conn.commit(); batch=[]
        if batch:
            conn.executemany('INSERT OR IGNORE INTO orders VALUES('+','.join('?' for _ in range(34))+')', batch); conn.commit()
        print(f"Loaded {conn.execute('SELECT COUNT(*) FROM orders').fetchone()[0]:,} orders into SQLite.", flush=True)
    if conn.execute('SELECT COUNT(*) FROM users').fetchone()[0] == 0:
        conn.execute('INSERT INTO users(username,password_hash,role,must_change,active,created_at) VALUES(?,?,?,?,?,?)', ('admin',hash_password('Admin123!Change'),'admin',1,1,now_iso()))
        conn.execute('INSERT INTO users(username,password_hash,role,must_change,active,created_at) VALUES(?,?,?,?,?,?)', ('reviewer',hash_password('Review123!Only'),'reviewer',1,1,now_iso()))
        print('First-run accounts created: admin / Admin123!Change, reviewer / Review123!Only (change both passwords after login).', flush=True)
    conn.commit(); conn.close()


def serialize_order(row):
    return {
      'id':row['id'],'extId':row['ext_id'] or '', 'orderId':row['order_id'] or '',
      'date':row['order_date'],'time':row['created_time'],'minute':row['minute'],
      'status':row['status'] or '', 'brand':row['brand'] or '', 'company':row['company'] or '', 'provider':row['provider'] or '',
      'branch':row['branch'] or '', 'branchRaw':row['branch_raw'] or '', 'city':row['city'] or '',
      'regionCode':row['region_code'] or '', 'region':row['region'] or '', 'driver':row['driver'] or '',
      'dur':{k:row[k] for k in DURATION_KEYS}, 'milestones':{k:row[k+'_at'] for k in MILESTONE_KEYS}, 'sourceFile':row['source_file'] or '', 'isDemo':False
    }

def rebuild_gzip_cache():
    tmp = DATA / 'orders.ndjson.gz.tmp'
    conn = connect()
    try:
        with gzip.open(tmp, 'wt', encoding='utf-8', newline='\n', compresslevel=6) as out:
            cur = conn.execute('SELECT * FROM orders ORDER BY order_date, minute, id')
            while True:
                rows=cur.fetchmany(2500)
                if not rows: break
                for row in rows: out.write(json.dumps(serialize_order(row),ensure_ascii=False,separators=(',',':'))+'\n')
        os.replace(tmp, SEED_PATH)
    finally: conn.close()


def get_session_user(handler):
    cookie = handler.headers.get('Cookie','')
    token = ''
    for part in cookie.split(';'):
        k, _, v = part.strip().partition('=')
        if k == 'sid': token=v
    if not token: return None
    digest=hashlib.sha256(token.encode()).hexdigest()
    conn=connect()
    row=conn.execute('SELECT u.id,u.username,u.role,u.must_change,u.active,s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?',(digest,)).fetchone()
    if not row or not row['active'] or row['expires_at'] < now_iso():
        if row: conn.execute('DELETE FROM sessions WHERE token_hash=?',(digest,)); conn.commit()
        conn.close(); return None
    conn.close()
    return {'id':row['id'],'username':row['username'],'role':row['role'],'mustChange':bool(row['must_change'])}


def normalize_headers(headers):
    return {re.sub(r'[^a-z0-9]+','_',str(h or '').replace('\ufeff','').strip().lower()).strip('_'):h for h in headers}

FIELD_ALIASES={
 'ext_id':['ext_id','extid','external_id','externalid'], 'order_id':['order_id','orderid','id'],
 'merchant':['merchant','brand','restaurant','restaurant_name'], 'provider':['third_party_logistics','delivery_company','provider','logistics_provider'],
 'status':['status','order_status'], 'pickup_name':['pickup_name','branch','branch_name','pickup'],
 'driver':['driver','driver_name','rider'], 'created_date':['createdatdate','created_at_date','created_date','order_date'],
 'created_time':['createdattime','created_at_time','created_time','order_time']
}
for k in DURATION_KEYS: FIELD_ALIASES[k]=[k]
for k in MILESTONE_KEYS:
    FIELD_ALIASES[k+'_date']=[k+'_timedate',k+'_time_date']
    FIELD_ALIASES[k+'_time']=[k+'_timetime',k+'_time_time']

def process_csv(conn, filename, content, username):
    # Decode BOM and sniff common comma / semicolon / tab exports.
    text=content.decode('utf-8-sig', errors='replace')
    sample=text[:8192]
    try: dialect=csv.Sniffer().sniff(sample, delimiters=',;\t|')
    except csv.Error: dialect=csv.excel
    reader=csv.DictReader(io.StringIO(text,newline=''), dialect=dialect)
    headers=reader.fieldnames or []
    normalized=normalize_headers(headers)
    field_map={key:next((normalized[a] for a in aliases if a in normalized),None) for key,aliases in FIELD_ALIASES.items()}
    missing=[x for x in ('created_date','created_time') if not field_map.get(x)]
    if missing: raise ValueError('Required creation date/time column(s) not found: '+', '.join(missing))
    if not field_map.get('ext_id') and not field_map.get('order_id'):
        raise ValueError('Neither ext_id nor order_id was found. Cannot safely deduplicate this export.')
    rules=setting(conn,'companyRules',DEFAULT_RULES)
    branches=setting(conn,'branchDirectory',DEFAULT_BRANCHES)
    bidx=branch_indexes(branches)
    seen=set(); rows_read=inserted=updated=duplicate_rows=skipped=0
    warnings=[]; seen_blank_fingerprints=set()
    for raw in reader:
        if not raw or not any(str(v or '').strip() for v in raw.values()): continue
        rows_read += 1
        def val(key):
            h=field_map.get(key); return str(raw.get(h,'') if h else '').strip()
        ext=val('ext_id'); oid=val('order_id')
        date=parse_date(val('created_date')); tm, minute=parse_time(val('created_time'))
        if not date or tm is None:
            skipped+=1; continue
        if not ext and not oid:
            skipped+=1; continue
        brand_source=val('merchant'); brand_aliases=setting(conn,'brandAliases',{}); alias_match=next((v for k,v in brand_aliases.items() if norm(k)==norm(brand_source)),None); brand=alias_match or canonical_brand(brand_source); provider=val('provider'); driver=val('driver')
        raw_branch=val('pickup_name'); branch,city,region_code,region=resolve_branch(bidx,brand,raw_branch)
        company=derive_company(driver,provider,rules)
        if ext: key='E:'+ext
        else: key=fallback_order_id(oid,date,tm,raw_branch)
        # If a blank-ext alias arrives after its ext_id row, do not create a second order.
        if not ext:
            alias=conn.execute('SELECT id FROM orders WHERE order_id=? AND order_date=? AND created_time=? AND branch_raw=? AND ext_id IS NOT NULL LIMIT 1',(oid,date,tm,raw_branch)).fetchone()
            if alias:
                duplicate_rows+=1; continue
            if key in seen:
                duplicate_rows+=1; continue
        else:
            # Replace an older fallback representation if this order now has its ext_id.
            fallback_key=fallback_order_id(oid,date,tm,raw_branch) if oid else None
            fallback=conn.execute('SELECT id FROM orders WHERE id=? AND order_id=?',(fallback_key, oid)).fetchone() if oid else None
            if fallback:
                conn.execute('DELETE FROM orders WHERE id=?',(fallback['id'],))
        if key in seen:
            duplicate_rows+=1
            continue
        seen.add(key)
        dur=[parse_num(val(k)) for k in DURATION_KEYS]
        milestone_values=[]
        for stage in MILESTONE_KEYS:
            md=parse_date(val(stage+'_date')); mt,_=parse_time(val(stage+'_time'))
            milestone_values.append((md+'T'+mt) if md and mt else None)
        before=conn.execute('SELECT 1 FROM orders WHERE id=? OR ext_id=? LIMIT 1',(key,ext or None)).fetchone()
        values=(key,ext or None,oid or None,date,tm,minute,val('status').lower(),brand,company,provider,branch,raw_branch,city,region_code,region,driver,*dur,*milestone_values,filename,now_iso())
        conn.execute('''INSERT INTO orders(id,ext_id,order_id,order_date,created_time,minute,status,brand,company,provider,branch,branch_raw,city,region_code,region,driver,unassigned_duration,to_pickup_duration,at_pickup_duration,picked_up_duration,in_delivery_duration,at_delivery_duration,trip_duration,unassigned_at,accepted_at,to_pickup_at,at_pickup_at,picked_up_at,in_delivery_at,at_delivery_at,delivered_at,cancelled_at,source_file,imported_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET ext_id=excluded.ext_id,order_id=excluded.order_id,order_date=excluded.order_date,created_time=excluded.created_time,minute=excluded.minute,status=excluded.status,brand=excluded.brand,company=excluded.company,provider=excluded.provider,branch=excluded.branch,branch_raw=excluded.branch_raw,city=excluded.city,region_code=excluded.region_code,region=excluded.region,driver=excluded.driver,unassigned_duration=excluded.unassigned_duration,to_pickup_duration=excluded.to_pickup_duration,at_pickup_duration=excluded.at_pickup_duration,picked_up_duration=excluded.picked_up_duration,in_delivery_duration=excluded.in_delivery_duration,at_delivery_duration=excluded.at_delivery_duration,trip_duration=excluded.trip_duration,unassigned_at=excluded.unassigned_at,accepted_at=excluded.accepted_at,to_pickup_at=excluded.to_pickup_at,at_pickup_at=excluded.at_pickup_at,picked_up_at=excluded.picked_up_at,in_delivery_at=excluded.in_delivery_at,at_delivery_at=excluded.at_delivery_at,delivered_at=excluded.delivered_at,cancelled_at=excluded.cancelled_at,source_file=excluded.source_file,imported_at=excluded.imported_at''',values)
        if before: updated+=1
        else: inserted+=1
    if not rows_read: warnings.append('No non-empty data rows found.')
    if skipped: warnings.append(f'{skipped:,} rows skipped because required order creation date/time or usable ID was missing.')
    conn.execute('INSERT INTO imports(filename,imported_at,rows_read,inserted,updated,duplicate_rows,skipped,warnings_json,user) VALUES(?,?,?,?,?,?,?,?,?)',
                 (filename,now_iso(),rows_read,inserted,updated,duplicate_rows,skipped,json.dumps(warnings),username))
    audit(conn,username,'csv_import',filename,{'rowsRead':rows_read,'inserted':inserted,'updated':updated,'duplicateRows':duplicate_rows,'skipped':skipped})
    conn.commit()
    return {'fileName':filename,'rowsRead':rows_read,'inserted':inserted,'updated':updated,'duplicateRows':duplicate_rows,'skipped':skipped,'warnings':warnings,'headers':headers,'mapping':field_map}


def excel_col(n):
    s=''
    while n:
        n,r=divmod(n-1,26); s=chr(65+r)+s
    return s

def xcell(ref, value, style=0):
    if value is None or value=='': return ''
    sty=f' s="{style}"' if style else ''
    if isinstance(value,bool): return f'<c r="{ref}"{sty} t="b"><v>{1 if value else 0}</v></c>'
    if isinstance(value,(int,float)) and not isinstance(value,bool):
        v=repr(value)
        return f'<c r="{ref}"{sty}><v>{v}</v></c>'
    s=escape(str(value))
    return f'<c r="{ref}"{sty} t="inlineStr"><is><t xml:space="preserve">{s}</t></is></c>'

def make_sheet_xml(rows, widths=None, freeze=True, autofilter=True):
    # rows is a sequence of lists
    max_col=max((len(r) for r in rows), default=1); last=excel_col(max_col)
    parts=['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">']
    if freeze: parts.append('<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>')
    if widths:
        parts.append('<cols>'+''.join(f'<col min="{i+1}" max="{i+1}" width="{w}" customWidth="1"/>' for i,w in enumerate(widths))+'</cols>')
    parts.append('<sheetData>')
    for ri,row in enumerate(rows,1):
        parts.append(f'<row r="{ri}">')
        for ci,value in enumerate(row,1):
            parts.append(xcell(f'{excel_col(ci)}{ri}',value,1 if ri==1 else 0))
        parts.append('</row>')
    parts.append('</sheetData>')
    if autofilter and len(rows)>1: parts.append(f'<autoFilter ref="A1:{last}{len(rows)}"/>')
    parts.append('</worksheet>')
    return ''.join(parts)

def build_xlsx(summary_rows, order_rows, order_headers):
    buff=io.BytesIO()
    with zipfile.ZipFile(buff,'w',zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml','''<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>''')
        z.writestr('_rels/.rels','''<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>''')
        z.writestr('xl/workbook.xml','''<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Order Details" sheetId="2" r:id="rId2"/></sheets></workbook>''')
        z.writestr('xl/_rels/workbook.xml.rels','''<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>''')
        z.writestr('xl/styles.xml','''<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="10"/><name val="Aptos"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="10"/><name val="Aptos"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF17263C"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs></styleSheet>''')
        # Summary has two columns and intentionally no data autofilter.
        z.writestr('xl/worksheets/sheet1.xml',make_sheet_xml(summary_rows,[34,38],freeze=False,autofilter=False))
        widths=[]
        for h in order_headers:
            widths.append(min(34,max(14,len(COLUMN_LABELS.get(h,h))+2)))
        z.writestr('xl/worksheets/sheet2.xml',make_sheet_xml([order_headers]+order_rows,widths,freeze=True,autofilter=True))
    return buff.getvalue()


def query_orders(conn, filters):
    where=[]; args=[]
    if filters.get('from'): where.append('order_date>=?'); args.append(filters['from'])
    if filters.get('to'): where.append('order_date<=?'); args.append(filters['to'])
    hf=filters.get('hourFrom'); ht=filters.get('hourTo')
    if hf is not None: where.append('minute>=?'); args.append(max(0,min(23,int(hf)))*60)
    if ht is not None: where.append('minute<?'); args.append(max(0,min(24,int(ht)))*60)
    for key,col in [('brands','brand'),('companies','company'),('branches','branch'),('drivers','driver'),('statuses','status')]:
        vals=filters.get(key)
        if vals:
            vals=[str(x) for x in vals if str(x)]
            if vals:
                where.append(col+' IN ('+','.join('?' for _ in vals)+')'); args.extend(vals)
    sql='SELECT * FROM orders'+(' WHERE '+' AND '.join(where) if where else '')+' ORDER BY order_date,minute,id'
    return conn.execute(sql,args)


class Handler(BaseHTTPRequestHandler):
    server_version='DashLogistics/1.0'
    def log_message(self, fmt, *args):
        sys.stdout.write('[%s] %s\n'%(self.log_date_time_string(),fmt%args))
    def send_json(self, code, data, headers=None):
        raw=json.dumps(data,ensure_ascii=False).encode('utf-8')
        self.send_response(code); self.send_header('Content-Type','application/json; charset=utf-8'); self.send_header('Content-Length',str(len(raw))); self.send_header('Cache-Control','no-store')
        for k,v in (headers or {}).items(): self.send_header(k,v)
        self.end_headers(); self.wfile.write(raw)
    def read_body(self, limit=MAX_UPLOAD):
        n=int(self.headers.get('Content-Length','0'))
        if n>limit: raise ValueError(f'Request is larger than the {limit//(1024*1024)} MB upload limit.')
        return self.rfile.read(n)
    def json_body(self):
        return json.loads(self.read_body(5*1024*1024).decode('utf-8') or '{}')
    def user(self): return get_session_user(self)
    def need_user(self, admin=False):
        u=self.user()
        if not u:
            self.send_json(401,{'error':'Please sign in again.'}); return None
        if admin and u['role']!='admin':
            self.send_json(403,{'error':'Admin access is required for this action.'}); return None
        return u
    def do_GET(self):
        path=urlparse(self.path).path
        if path=='/api/health': return self.send_json(200,{'ok':True,'product':'Dash Logistics'})
        if path=='/api/me':
            u=self.user(); return self.send_json(200,{'user':u})
        if path=='/api/bootstrap':
            u=self.need_user();
            if not u:return
            conn=connect()
            try:
                count=conn.execute('SELECT COUNT(*) n FROM orders').fetchone()['n']
                dates=conn.execute('SELECT MIN(order_date) min_date,MAX(order_date) max_date FROM orders').fetchone()
                imports=[dict(r) for r in conn.execute('SELECT id,filename,imported_at,rows_read,inserted,updated,duplicate_rows,skipped,user FROM imports ORDER BY id DESC LIMIT 100')]
                # Initial source files are summarized separately from subsequent imports.
                dims={k:[r[0] for r in conn.execute(f'SELECT DISTINCT {col} FROM orders WHERE {col} IS NOT NULL AND {col}<>\'\' ORDER BY {col}')]
                      for k,col in [('brands','brand'),('companies','company'),('branches','branch'),('drivers','driver'),('statuses','status'),('cities','city')]}
                health={'uniqueOrders':count,'from':dates['min_date'],'to':dates['max_date'],
                        'withoutCompany':conn.execute("SELECT COUNT(*) FROM orders WHERE company='' OR company IS NULL").fetchone()[0],
                        'withoutBrand':conn.execute("SELECT COUNT(*) FROM orders WHERE brand='' OR brand IS NULL").fetchone()[0],
                        'withoutBranch':conn.execute("SELECT COUNT(*) FROM orders WHERE branch='' OR branch IS NULL").fetchone()[0],
                        'withoutCreationTimestamp':conn.execute("SELECT COUNT(*) FROM orders WHERE order_date='' OR created_time=''").fetchone()[0],
                        'missingExtId':conn.execute("SELECT COUNT(*) FROM orders WHERE ext_id IS NULL OR ext_id=''").fetchone()[0],
                        'fallbackIdentifiers':conn.execute("SELECT COUNT(*) FROM orders WHERE id LIKE 'O:%'").fetchone()[0],
                        'negativeDurations':sum(conn.execute(f'SELECT COUNT(*) FROM orders WHERE {c}<0').fetchone()[0] for c in DURATION_KEYS),
                        'missingDurations':conn.execute('SELECT COUNT(*) FROM orders WHERE trip_duration IS NULL').fetchone()[0]}
                payload={'user':u,'ordersCount':count,'dateRange':dict(dates),'dimensions':dims,'imports':imports,'companyRules':setting(conn,'companyRules',DEFAULT_RULES),'branchDirectory':setting(conn,'branchDirectory',DEFAULT_BRANCHES),'slaRules':setting(conn,'slaRules',{}),'brandAliases':setting(conn,'brandAliases',{}),'customGroups':setting(conn,'customGroups',[]),'health':health,'manifest':MANIFEST,'columnLabels':COLUMN_LABELS}
                if u['role']=='admin': payload['users']=[{'username':r['username'],'role':r['role'],'active':bool(r['active']),'mustChange':bool(r['must_change']),'createdAt':r['created_at']} for r in conn.execute('SELECT * FROM users ORDER BY username')]
                self.send_json(200,payload)
            finally: conn.close()
            return
        if path=='/api/orders':
            u=self.need_user();
            if not u:return
            # Browsers transparently decompress Content-Encoding:gzip; client parses NDJSON.
            self.send_response(200); self.send_header('Content-Type','application/x-ndjson; charset=utf-8'); self.send_header('Content-Encoding','gzip'); self.send_header('Content-Length',str(SEED_PATH.stat().st_size)); self.send_header('Cache-Control','no-store'); self.end_headers()
            with SEED_PATH.open('rb') as f:
                while True:
                    block=f.read(1024*1024)
                    if not block: break
                    self.wfile.write(block)
            return
        if path=='/api/settings':
            u=self.need_user();
            if not u:return
            conn=connect()
            try: self.send_json(200,{k:setting(conn,k,v) for k,v in [('companyRules',DEFAULT_RULES),('branchDirectory',DEFAULT_BRANCHES),('slaRules',{}),('brandAliases',{}),('customGroups',[])]})
            finally: conn.close()
            return
        if path=='/api/audit':
            u=self.need_user(admin=True)
            if not u:return
            conn=connect()
            try: self.send_json(200,[dict(r) for r in conn.execute('SELECT * FROM audit_log ORDER BY id DESC LIMIT 250')])
            finally: conn.close()
            return
        return self.serve_static(path)

    def do_POST(self):
        path=urlparse(self.path).path
        if path=='/api/login':
            try: body=self.json_body()
            except Exception as e: return self.send_json(400,{'error':str(e)})
            username=str(body.get('username','')).strip(); password=str(body.get('password',''))
            conn=connect(); row=conn.execute('SELECT * FROM users WHERE username=? COLLATE NOCASE AND active=1',(username,)).fetchone()
            if not row or not verify_password(password,row['password_hash']):
                conn.close(); time.sleep(.35); return self.send_json(401,{'error':'Incorrect username or password.'})
            token=secrets.token_urlsafe(36); digest=hashlib.sha256(token.encode()).hexdigest(); expires=(dt.datetime.now().astimezone()+dt.timedelta(hours=SESSION_HOURS)).isoformat(timespec='seconds')
            conn.execute('DELETE FROM sessions WHERE user_id=?',(row['id'],)); conn.execute('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)',(digest,row['id'],expires,now_iso())); audit(conn,username,'login'); conn.commit(); conn.close()
            cookie=f'sid={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={SESSION_HOURS*3600}'
            return self.send_json(200,{'user':{'username':username,'role':row['role'],'mustChange':bool(row['must_change'])}}, {'Set-Cookie':cookie})
        if path=='/api/logout':
            u=self.user(); cookie='sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'
            if u:
                c=connect(); token=''
                for p in self.headers.get('Cookie','').split(';'):
                    k,_,v=p.strip().partition('=')
                    if k=='sid':token=v
                if token:c.execute('DELETE FROM sessions WHERE token_hash=?',(hashlib.sha256(token.encode()).hexdigest(),))
                audit(c,u['username'],'logout');c.commit();c.close()
            return self.send_json(200,{'ok':True},{'Set-Cookie':cookie})
        if path=='/api/change-password':
            u=self.need_user();
            if not u:return
            try: b=self.json_body(); old=str(b.get('oldPassword','')); new=str(b.get('newPassword',''))
            except Exception as e:return self.send_json(400,{'error':str(e)})
            if len(new)<10:return self.send_json(400,{'error':'Use at least 10 characters for the new password.'})
            c=connect(); row=c.execute('SELECT password_hash FROM users WHERE id=?',(u['id'],)).fetchone()
            if not row or not verify_password(old,row['password_hash']):c.close();return self.send_json(400,{'error':'Current password is incorrect.'})
            c.execute('UPDATE users SET password_hash=?,must_change=0 WHERE id=?',(hash_password(new),u['id']));audit(c,u['username'],'password_changed');c.commit();c.close()
            return self.send_json(200,{'ok':True})
        if path=='/api/import':
            u=self.need_user(admin=True)
            if not u:return
            ctype=self.headers.get('Content-Type','')
            if 'multipart/form-data' not in ctype:
                return self.send_json(400,{'error':'Upload a CSV file using multipart/form-data.'})
            try:
                body=self.read_body()
                wrapped=(f'Content-Type: {ctype}\r\nMIME-Version: 1.0\r\n\r\n').encode()+body
                msg=BytesParser(policy=email.policy.default).parsebytes(wrapped)
                files=[]
                if msg.is_multipart():
                    for part in msg.iter_parts():
                        fn=part.get_filename()
                        if fn: files.append((Path(fn).name,part.get_payload(decode=True) or b''))
                if not files: raise ValueError('No file was attached.')
                conn=connect(); results=[]
                for name,payload in files:
                    if not name.lower().endswith('.csv'): raise ValueError(f'{name} is not a CSV file.')
                    results.append(process_csv(conn,name,payload,u['username']))
                conn.close(); rebuild_gzip_cache()
                return self.send_json(200,{'results':results})
            except Exception as e:
                try: conn.close()
                except Exception: pass
                return self.send_json(400,{'error':str(e)})
        if path=='/api/users':
            u=self.need_user(admin=True)
            if not u:return
            try:b=self.json_body(); username=str(b.get('username','')).strip(); password=str(b.get('password','')); role=b.get('role','reviewer')
            except Exception as e:return self.send_json(400,{'error':str(e)})
            if not re.fullmatch(r'[A-Za-z0-9_.-]{3,32}',username):return self.send_json(400,{'error':'Username must be 3–32 characters: letters, numbers, dot, underscore or hyphen.'})
            if len(password)<10:return self.send_json(400,{'error':'Temporary password must be at least 10 characters.'})
            if role not in ('admin','reviewer'):return self.send_json(400,{'error':'Role must be admin or reviewer.'})
            c=connect()
            try:
                c.execute('INSERT INTO users(username,password_hash,role,must_change,active,created_at) VALUES(?,?,?,?,?,?)',(username,hash_password(password),role,1,1,now_iso()))
                audit(c,u['username'],'user_created',username,{'role':role});c.commit()
                return self.send_json(201,{'ok':True,'username':username,'role':role,'mustChange':True})
            except sqlite3.IntegrityError:return self.send_json(409,{'error':'That username already exists.'})
            finally:c.close()
        if path=='/api/groups':
            u=self.need_user(admin=True)
            if not u:return
            try:b=self.json_body();name=str(b.get('name','')).strip();definition=b.get('definition') or {}
            except Exception as e:return self.send_json(400,{'error':str(e)})
            if not name:return self.send_json(400,{'error':'Group name is required.'})
            c=connect()
            try:
                groups=setting(c,'customGroups',[])
                gid=secrets.token_hex(6)
                groups=[g for g in groups if g.get('name','').casefold()!=name.casefold()]
                groups.append({'id':gid,'name':name,'definition':definition,'updatedAt':now_iso(),'updatedBy':u['username']})
                save_setting(c,'customGroups',groups);audit(c,u['username'],'group_saved',name);c.commit()
                return self.send_json(201,{'groups':groups})
            finally:c.close()
        if path=='/api/export.xlsx':
            u=self.need_user()
            if not u:return
            try:b=self.json_body(); filters=b.get('filters') or {}; requested=b.get('columns') or [c for c in ORDER_COLUMNS if c not in ('id','minute','branch_raw','provider')]
            except Exception as e:return self.send_json(400,{'error':str(e)})
            headers=[c for c in requested if c in ORDER_COLUMNS and c!='id']
            if not headers: headers=['order_date','created_time','status','brand','company','branch','driver','trip_duration']
            c=connect()
            try:
                rows=[]; total=delivered=cancelled=rejected=transferred=0; trip=[]; stage={k:[] for k in DURATION_KEYS}; statuses={}
                cur=query_orders(c,filters)
                for r in cur:
                    total+=1; st=(r['status'] or '').lower(); statuses[st]=statuses.get(st,0)+1
                    if st=='delivered':
                        delivered+=1
                        if r['trip_duration'] is not None and r['trip_duration']>=0:trip.append(r['trip_duration'])
                        for k in DURATION_KEYS:
                            v=r[k]
                            if v is not None and v>=0:stage[k].append(v)
                    if st in ('cancelled','canceled','provider_cancelled'):cancelled+=1
                    if st=='rejected':rejected+=1
                    if st in ('transferred','transfer','transferred_out','transferred-out'):transferred+=1
                    vals=[]
                    for h in headers:
                        field={'order_date':'order_date','created_time':'created_time','minute':'minute','provider':'provider','region_code':'region_code','branch_raw':'branch_raw','source_file':'source_file','ext_id':'ext_id','order_id':'order_id','unassigned_at':'unassigned_at','accepted_at':'accepted_at','to_pickup_at':'to_pickup_at','at_pickup_at':'at_pickup_at','picked_up_at':'picked_up_at','in_delivery_at':'in_delivery_at','at_delivery_at':'at_delivery_at','delivered_at':'delivered_at','cancelled_at':'cancelled_at'}.get(h,h)
                        v=r[field]
                        vals.append(v)
                    rows.append(vals)
                avg=lambda xs: sum(xs)/len(xs) if xs else None
                def fmt(x):return round(x,2) if x is not None else None
                summary=[['LOGISTICS PERFORMANCE REPORT',''],['Generated at',now_iso()],['Date from',filters.get('from') or 'All'],['Date to',filters.get('to') or 'All'],['Creation hour from',filters.get('hourFrom',0)],['Creation hour to (exclusive)',filters.get('hourTo',24)],['Total orders',total],['Delivered orders',delivered],['Delivered rate',fmt(delivered/total if total else None)],['Cancelled orders',cancelled],['Cancellation rate',fmt(cancelled/total if total else None)],['Rejected orders',rejected],['Transferred orders',transferred],['Average delivery time (min)',fmt(avg(trip))],['Average trip duration (min)',fmt(avg(trip))]]
                for k in DURATION_KEYS: summary.append([COLUMN_LABELS.get(k,k),fmt(avg(stage[k]))])
                summary += [['Statuses',''],*[[k,v] for k,v in sorted(statuses.items())],['Included records',len(rows)],['Note','Date and hour filters use order creation date/time only. Stage durations belong to selected orders even if the stage occurred outside the selected hour window.']]
                data=build_xlsx(summary,rows,[COLUMN_LABELS.get(h,h) for h in headers])
                self.send_response(200);self.send_header('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');self.send_header('Content-Length',str(len(data)));self.send_header('Content-Disposition',f'attachment; filename="Logistics_Report_{filters.get("from","all")}_{filters.get("to","all")}.xlsx"');self.send_header('Cache-Control','no-store');self.end_headers();self.wfile.write(data)
                audit(c,u['username'],'excel_export','filtered_orders',{'rows':len(rows),'columns':headers});c.commit()
            finally:c.close()
            return
        return self.send_json(404,{'error':'Endpoint not found.'})

    def do_PUT(self):
        path=urlparse(self.path).path
        u=self.need_user(admin=True)
        if not u:return
        try:b=self.json_body()
        except Exception as e:return self.send_json(400,{'error':str(e)})
        allowed={'companyRules','branchDirectory','slaRules','brandAliases'}
        key=path.removeprefix('/api/settings/')
        if key in allowed:
            c=connect()
            try:
                if key=='companyRules':
                    if not isinstance(b,dict) or not isinstance(b.get('prefixAliases',{}),dict) or not isinstance(b.get('providerAliases',{}),dict):return self.send_json(400,{'error':'Invalid company mapping structure.'})
                if key=='branchDirectory':
                    if not isinstance(b,list):return self.send_json(400,{'error':'Branch directory must be a list.'})
                    for item in b:
                        # Blank brand is allowed for generic pickup-name → city mappings.
                        if not item.get('branch') or not item.get('city'): return self.send_json(400,{'error':'Every branch requires a branch name and city; brand may be blank for a generic mapping.'})
                if key=='slaRules':
                    if not isinstance(b,dict) or any(not isinstance(v,(int,float)) or v<=0 or v>240 for v in b.values()):return self.send_json(400,{'error':'SLA values must be positive minutes up to 240.'})
                if key=='brandAliases' and not isinstance(b,dict):return self.send_json(400,{'error':'Brand aliases must be an object.'})
                save_setting(c,key,b);audit(c,u['username'],'settings_updated',key);c.commit()
                if key in ('companyRules','branchDirectory','brandAliases'):
                    self.reclassify_all(c)
                    c.commit();rebuild_gzip_cache()
                return self.send_json(200,{'ok':True,'key':key})
            finally:c.close()
        return self.send_json(404,{'error':'Setting not found.'})

    def reclassify_all(self,c):
        rules=setting(c,'companyRules',DEFAULT_RULES); branches=setting(c,'branchDirectory',DEFAULT_BRANCHES); aliases=setting(c,'brandAliases',{}); idx=branch_indexes(branches)
        cur=c.execute('SELECT id,driver,provider,brand,branch_raw FROM orders')
        while True:
            batch=cur.fetchmany(3000)
            if not batch:break
            for r in batch:
                company=derive_company(r['driver'],r['provider'],rules)
                brand=next((v for k,v in aliases.items() if norm(k)==norm(r['brand'])),canonical_brand(r['brand']))
                branch,city,rcode,region=resolve_branch(idx,brand,r['branch_raw'])
                c.execute('UPDATE orders SET company=?,brand=?,branch=?,city=?,region_code=?,region=? WHERE id=?',(company,brand,branch,city,rcode,region,r['id']))

    def do_DELETE(self):
        path=urlparse(self.path).path
        u=self.need_user(admin=True)
        if not u:return
        match=re.fullmatch(r'/api/users/([^/]+)',path)
        if match:
            username=unquote(match.group(1))
            if username.casefold()==u['username'].casefold():return self.send_json(400,{'error':'You cannot remove your own account.'})
            c=connect(); row=c.execute('SELECT id FROM users WHERE username=?',(username,)).fetchone()
            if not row:c.close();return self.send_json(404,{'error':'User not found.'})
            c.execute('UPDATE users SET active=0 WHERE id=?',(row['id'],));c.execute('DELETE FROM sessions WHERE user_id=?',(row['id'],));audit(c,u['username'],'user_disabled',username);c.commit();c.close()
            return self.send_json(200,{'ok':True})
        m=re.fullmatch(r'/api/groups/([^/]+)',path)
        if m:
            gid=unquote(m.group(1));c=connect();groups=setting(c,'customGroups',[]);groups=[g for g in groups if g.get('id')!=gid];save_setting(c,'customGroups',groups);audit(c,u['username'],'group_deleted',gid);c.commit();c.close();return self.send_json(200,{'groups':groups})
        return self.send_json(404,{'error':'Endpoint not found.'})

    def serve_static(self,path):
        if path=='/':path='/index.html'
        safe=(ROOT / unquote(path.lstrip('/'))).resolve()
        if ROOT.resolve() not in safe.parents and safe!=ROOT.resolve():return self.send_json(403,{'error':'Forbidden'})
        if not safe.is_file():return self.send_json(404,{'error':'File not found.'})
        ctype=mimetypes.guess_type(str(safe))[0] or 'application/octet-stream'
        if safe.suffix in ('.js','.mjs'):ctype='text/javascript; charset=utf-8'
        self.send_response(200);self.send_header('Content-Type',ctype);self.send_header('Content-Length',str(safe.stat().st_size));self.send_header('X-Content-Type-Options','nosniff');self.end_headers()
        with safe.open('rb') as f:
            while True:
                block=f.read(1024*1024)
                if not block:break
                self.wfile.write(block)


def main():
    p=argparse.ArgumentParser(description='Run the Dash Logistics performance dashboard')
    p.add_argument('--host',default=os.environ.get('DASH_LOGISTICS_HOST',HOST));p.add_argument('--port',type=int,default=int(os.environ.get('DASH_LOGISTICS_PORT',PORT)))
    p.add_argument('--reset-db',action='store_true',help='Delete the local SQLite database and recreate it from original seed files')
    args=p.parse_args()
    if args.reset_db:
        for suffix in ('','-wal','-shm'):
            target=Path(str(DB_PATH)+suffix)
            if target.exists():target.unlink()
    ensure_db()
    app=ThreadingHTTPServer((args.host,args.port),Handler)
    print(f'\nDash Logistics is running at http://{args.host}:{args.port}',flush=True)
    if args.host in ('0.0.0.0','::'):print('Network access enabled: use only on a trusted network and behind HTTPS before hosting.',flush=True)
    print('Data store: '+str(DB_PATH),flush=True)
    try:app.serve_forever()
    except KeyboardInterrupt:print('\nStopping…')
    finally:app.server_close()

if __name__=='__main__':main()
