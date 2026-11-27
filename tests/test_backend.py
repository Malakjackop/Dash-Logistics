import csv
import gzip
import http.cookiejar
import io
import json
import os
import sqlite3
import tempfile
import threading
import unittest
import urllib.request
import urllib.error
import zipfile
from pathlib import Path

import sys
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import server


class DashboardBackendTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix='northstar-test-')
        tmp = Path(cls.temp.name)
        server.DATA = tmp
        server.DB_PATH = tmp / 'test.sqlite3'
        server.SEED_PATH = tmp / 'orders.ndjson.gz'
        server.MANIFEST_PATH = tmp / 'manifest.json'
        # One pre-existing order to prove upsert behavior and persistent history.
        seed = {
            'id': 'E:BASE-1', 'extId': 'BASE-1', 'orderId': 'BASE-O',
            'date': '2026-10-01', 'time': '10:00:00', 'minute': 600,
            'status': 'delivered', 'brand': 'Seed Brand', 'company': 'Seed Co',
            'provider': 'Seed Provider', 'branch': 'Seed Branch', 'branchRaw': 'Seed Branch',
            'city': 'Seed City', 'regionCode': '', 'region': '', 'driver': 'SEED-1',
            'dur': {k: 20 for k in server.DURATION_KEYS}, 'milestones': {}, 'sourceFile': 'seed'
        }
        with gzip.open(server.SEED_PATH, 'wt', encoding='utf-8') as f:
            f.write(json.dumps(seed) + '\n')
        server.ensure_db()
        cls.httpd = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f'http://127.0.0.1:{cls.httpd.server_address[1]}'
        cls.jar = http.cookiejar.CookieJar()
        cls.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cls.jar))
        cls.login('admin', 'Admin123!Change')

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=3)
        cls.temp.cleanup()

    @classmethod
    def login(cls, username, password):
        data = json.dumps({'username': username, 'password': password}).encode()
        req = urllib.request.Request(cls.base + '/api/login', data=data, headers={'Content-Type': 'application/json'})
        with cls.opener.open(req) as response:
            assert response.status == 200
            return json.loads(response.read())

    def request_json(self, path, method='GET', payload=None, expected=200):
        data = None if payload is None else json.dumps(payload).encode()
        req = urllib.request.Request(self.base + path, data=data, method=method,
             headers={'Content-Type': 'application/json'} if data is not None else {})
        try:
            response = self.opener.open(req)
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, expected, e.read().decode('utf-8', 'replace'))
            return e.code, json.loads(e.read() or b'{}')
        with response:
            body = response.read()
            self.assertEqual(response.status, expected)
            return response.status, json.loads(body or b'{}')

    def post_csv(self, filename, text, expected=200):
        boundary = '----NorthstarBoundaryTest'
        payload = (
            f'--{boundary}\r\n'
            f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
            'Content-Type: text/csv\r\n\r\n' + text + '\r\n'
            f'--{boundary}--\r\n'
        ).encode()
        req = urllib.request.Request(self.base + '/api/import', data=payload, method='POST',
             headers={'Content-Type': f'multipart/form-data; boundary={boundary}'})
        try:
            with self.opener.open(req) as response:
                body = json.loads(response.read())
                self.assertEqual(response.status, expected)
                return body
        except urllib.error.HTTPError as e:
            body = e.read()
            self.assertEqual(e.code, expected, body.decode('utf-8', 'replace'))
            return json.loads(body or b'{}')

    def test_first_run_credentials_authenticate_and_wrong_password_is_rejected(self):
        for username, password, expected_role in [
            ('admin', 'Admin123!Change', 'admin'),
            ('reviewer', 'Review123!Only', 'reviewer'),
        ]:
            req = urllib.request.Request(
                self.base + '/api/login',
                data=json.dumps({'username': username, 'password': password}).encode(),
                headers={'Content-Type': 'application/json'},
            )
            with urllib.request.urlopen(req) as response:
                payload = json.loads(response.read())
                self.assertEqual(response.status, 200)
                self.assertEqual(payload['user']['role'], expected_role)
                self.assertTrue(payload['user']['mustChange'])

        bad = urllib.request.Request(
            self.base + '/api/login',
            data=json.dumps({'username': 'admin', 'password': 'wrong-password'}).encode(),
            headers={'Content-Type': 'application/json'},
        )
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(bad)
        self.assertEqual(caught.exception.code, 401)

    def test_csv_import_upsert_dynamic_dimensions_and_role_permissions(self):
        headers = 'ext_id,order_id,status,merchant,third_party_logistics,pickup_name,driver,createdAtDate,createdAtTime,trip_duration,to_pickup_duration,at_pickup_duration,in_delivery_duration,at_delivery_duration'
        new = 'NEW-1,NEW-ORDER,delivered,Brand X,Provider X,Branch X,ZX-101,27-11-2026,14:30:00,25,5,3,12,2'
        first = self.post_csv('new-entity.csv', headers + '\n' + new + '\n' + new)
        result = first['results'][0]
        self.assertEqual(result['inserted'], 1)
        self.assertEqual(result['updated'], 0)
        self.assertEqual(result['duplicateRows'], 1)

        updated = new.replace(',delivered,', ',cancelled,').replace(',25,5,3,12,2', ',40,8,6,20,4')
        second = self.post_csv('update-existing.csv', headers + '\n' + updated)
        self.assertEqual(second['results'][0]['inserted'], 0)
        self.assertEqual(second['results'][0]['updated'], 1)

        _, meta = self.request_json('/api/bootstrap')
        self.assertIn('Brand X', meta['dimensions']['brands'])
        self.assertIn('ZX', meta['dimensions']['companies'])
        self.assertIn('Branch X', meta['dimensions']['branches'])
        self.assertEqual(meta['ordersCount'], 2)  # Original order preserved; imported ID was updated, not duplicated.

        rules = meta['companyRules']
        rules['prefixAliases']['ZX'] = 'New Logistics Company'
        _, ok = self.request_json('/api/settings/companyRules', 'PUT', rules)
        self.assertTrue(ok['ok'])
        directory = meta['branchDirectory'] + [{
            'brand': 'Brand X', 'branch': 'Branch X', 'city': 'New City',
            'region': 'North', 'regionCode': 'N1', 'aliases': ['Branch X', 'BX-001']
        }, {
            'brand': '', 'branch': 'Generic pickup alias', 'city': 'Generic City',
            'region': '', 'regionCode': '', 'aliases': ['Generic pickup alias']
        }]
        _, ok = self.request_json('/api/settings/branchDirectory', 'PUT', directory)
        self.assertTrue(ok['ok'])
        _, meta2 = self.request_json('/api/bootstrap')
        self.assertIn('New Logistics Company', meta2['dimensions']['companies'])
        self.assertIn('New City', [b.get('city') for b in meta2['branchDirectory'] if b.get('branch') == 'Branch X'])
        self.assertIn('Generic City', [b.get('city') for b in meta2['branchDirectory'] if b.get('branch') == 'Generic pickup alias'])

        # A new Admin can create a Reviewer account; Reviewer is blocked from write endpoints.
        _, created = self.request_json('/api/users', 'POST', {'username':'review_test','password':'TempPass!1234','role':'reviewer'}, 201)
        self.assertTrue(created['mustChange'])
        self.__class__.login('review_test', 'TempPass!1234')
        self.request_json('/api/settings/brandAliases', 'PUT', {'Brand X':'Canonical Brand X'}, 403)
        self.post_csv('forbidden.csv', headers + '\n' + new.replace('NEW-1','NEW-2'), 403)

        # Reviewer still has read access and one-click Excel export permission.
        export_payload = json.dumps({
            'filters': {'from':'2026-11-27','to':'2026-11-27','hourFrom':13,'hourTo':15},
            'columns':['order_date','created_time','status','brand','company','branch','trip_duration']
        }).encode()
        req = urllib.request.Request(self.base + '/api/export.xlsx', data=export_payload,
            headers={'Content-Type':'application/json'}, method='POST')
        with self.opener.open(req) as response:
            workbook = response.read()
            self.assertEqual(response.status, 200)
            with zipfile.ZipFile(io.BytesIO(workbook)) as zf:
                self.assertIsNone(zf.testzip())
                self.assertIn('xl/worksheets/sheet1.xml', zf.namelist())
                self.assertIn('xl/worksheets/sheet2.xml', zf.namelist())

        # Ensure no customer-identifying columns are present in the stored schema.
        conn = server.connect()
        try:
            columns = {r['name'] for r in conn.execute('PRAGMA table_info(orders)')}
            forbidden = {'customer_name','customer_phone','customer_address','otp','tracking_link','customer_latitude','customer_longitude'}
            self.assertFalse(columns & forbidden)
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM orders').fetchone()[0], 2)
        finally:
            conn.close()


if __name__ == '__main__':
    unittest.main(verbosity=2)
