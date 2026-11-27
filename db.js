const DB_NAME = 'northstar-logistics-intelligence';
const DB_VERSION = 1;
const ORDER_STORE = 'orders';
const IMPORT_STORE = 'imports';
const META_STORE = 'meta';

let dbPromise;

export function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(ORDER_STORE)) {
        const store = db.createObjectStore(ORDER_STORE, { keyPath: 'id' });
        store.createIndex('date', 'date', { unique: false });
        store.createIndex('brand', 'brand', { unique: false });
        store.createIndex('company', 'company', { unique: false });
        store.createIndex('branch', 'branch', { unique: false });
        store.createIndex('driver', 'driver', { unique: false });
        store.createIndex('orderId', 'orderId', { unique: false });
      }
      if (!db.objectStoreNames.contains(IMPORT_STORE)) db.createObjectStore(IMPORT_STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open the local database.'));
    request.onblocked = () => reject(new Error('The local database is blocked by another open tab. Close other dashboard tabs and retry.'));
  });
  return dbPromise;
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Database transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('Database transaction was aborted.'));
  });
}

export async function countOrders() {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const req = db.transaction(ORDER_STORE, 'readonly').objectStore(ORDER_STORE).count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getAllOrders() {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const req = db.transaction(ORDER_STORE, 'readonly').objectStore(ORDER_STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function getAllImports() {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const req = db.transaction(IMPORT_STORE, 'readonly').objectStore(IMPORT_STORE).getAll();
    req.onsuccess = () => resolve((req.result || []).sort((a, b) => b.importedAt.localeCompare(a.importedAt)));
    req.onerror = () => reject(req.error);
  });
}

export async function getMeta(key) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const req = db.transaction(META_STORE, 'readonly').objectStore(META_STORE).get(key);
    req.onsuccess = () => resolve(req.result?.value ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function putMeta(key, value) {
  const db = await openDatabase();
  const tx = db.transaction(META_STORE, 'readwrite');
  tx.objectStore(META_STORE).put({ key, value });
  await transactionDone(tx);
}

export async function putOrders(records) {
  const db = await openDatabase();
  const tx = db.transaction(ORDER_STORE, 'readwrite');
  const store = tx.objectStore(ORDER_STORE);
  for (const record of records) store.put(record);
  await transactionDone(tx);
}

export async function putImport(entry) {
  const db = await openDatabase();
  const tx = db.transaction(IMPORT_STORE, 'readwrite');
  tx.objectStore(IMPORT_STORE).put(entry);
  await transactionDone(tx);
}

export async function deleteDemoOrders() {
  const db = await openDatabase();
  const tx = db.transaction(ORDER_STORE, 'readwrite');
  const store = tx.objectStore(ORDER_STORE);
  const req = store.openCursor();
  let deleted = 0;
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    if (cursor.value.isDemo) { cursor.delete(); deleted++; }
    cursor.continue();
  };
  await transactionDone(tx);
  return deleted;
}
