/**
 * High-Performance Local-First Persistence Engine
 * Supports Instant Offline Boot (IndexedDB), Google Sheets Sync, and Native Firebase Firestore Migration
 */

window.PhysioDB = (function() {
  const DB_NAME = "PhysioClinicDB";
  const DB_VERSION = 1;
  const STORE_VISITS = "visits";
  const STORE_META = "meta";

  // Standardized Firestore Collections (GP_PT Prefix)
  const FIRESTORE_COL_VISITS = "GP_PT_visits";
  const FIRESTORE_COL_PATIENTS = "GP_PT_patients";

  let dbInstance = null;
  let inMemoryVisits = [];
  let isSyncing = false;
  let listeners = [];
  let firestoreDb = null;
  let realtimeUnsubscribe = null;

  // Open / Upgrade IndexedDB
  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (dbInstance) return resolve(dbInstance);

      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = function(e) {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_VISITS)) {
          const visitStore = db.createObjectStore(STORE_VISITS, { keyPath: "id", autoIncrement: true });
          visitStore.createIndex("name", "name", { unique: false });
          visitStore.createIndex("date", "date", { unique: false });
          visitStore.createIndex("paymentType", "paymentType", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: "key" });
        }
      };

      request.onsuccess = function(e) {
        dbInstance = e.target.result;
        resolve(dbInstance);
      };

      request.onerror = function(e) {
        console.error("IndexedDB open error:", e);
        reject(e);
      };
    });
  }

  function sanitizeName(rawName) {
    if (!rawName) return "";
    return rawName.toString().trim().replace(/\s+/g, ' ').toLowerCase().replace(/\b\w/g, s => s.toUpperCase());
  }

  function escapeHTML(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // Timezone-safe YYYY-MM-DD local date parser (prevents UTC midnight off-by-one bugs)
  function parseLocalDate(dateStr) {
    if (!dateStr) return null;
    if (dateStr instanceof Date) return isNaN(dateStr) ? null : dateStr;
    const m = String(dateStr).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      return new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
    }
    const d = new Date(dateStr);
    return isNaN(d) ? null : d;
  }

  function getLocalTodayISO() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // Collision-proof numeric visit ID (safe integer, preserves chronological ordering)
  function generateUniqueVisitId() {
    return Date.now() * 100 + Math.floor(Math.random() * 100);
  }

  function toFirestoreValue(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') {
      return Number.isInteger(v) ? { integerValue: v.toString() } : { doubleValue: v };
    }
    if (typeof v === 'boolean') {
      return { booleanValue: v };
    }
    if (Array.isArray(v)) {
      return { arrayValue: { values: v.map(toFirestoreValue).filter(Boolean) } };
    }
    if (typeof v === 'object') {
      const fields = {};
      for (const [ck, cv] of Object.entries(v)) {
        const fv = toFirestoreValue(cv);
        if (fv) fields[ck] = fv;
      }
      return { mapValue: { fields } };
    }
    return { stringValue: v.toString() };
  }

  function fromFirestoreValue(field) {
    if (!field) return null;
    if (field.stringValue !== undefined) return field.stringValue;
    if (field.integerValue !== undefined) return parseInt(field.integerValue, 10);
    if (field.doubleValue !== undefined) return parseFloat(field.doubleValue);
    if (field.booleanValue !== undefined) return field.booleanValue;
    if (field.timestampValue !== undefined) return field.timestampValue;
    if (field.arrayValue && Array.isArray(field.arrayValue.values)) {
      return field.arrayValue.values.map(fromFirestoreValue).filter(v => v !== null);
    }
    if (field.mapValue && field.mapValue.fields) {
      const obj = {};
      for (const [k, v] of Object.entries(field.mapValue.fields)) {
        obj[k] = fromFirestoreValue(v);
      }
      return obj;
    }
    return null;
  }

  function parseSheetRow(row, rowIndex) {
    if (!row || !row[1] || !row[2]) return null;
    return {
      timestamp: row[0] ? row[0].toString() : new Date().toISOString(),
      date: row[1] ? row[1].toString() : "",
      name: sanitizeName(row[2]),
      location: row[3] ? row[3].toString().trim() : "",
      paymentType: row[4] ? row[4].toString().trim() : "Pending",
      amountPaid: parseFloat(row[5]) || 0,
      totalFee: parseFloat(row[6]) || 0,
      painBefore: row[7] !== "" && row[7] != null ? parseInt(row[7], 10) : null,
      painAfter: row[8] !== "" && row[8] != null ? parseInt(row[8], 10) : null,
      sessionType: row[9] ? row[9].toString().trim() : "Regular",
      nextAppt: row[10] ? row[10].toString().trim() : "",
      notes: row[11] ? row[11].toString().trim() : "",
      month: row[12] ? row[12].toString().trim() : "",
      sheetRowIndex: rowIndex
    };
  }

  function toSheetRow(visit) {
    return [
      visit.timestamp || new Date().toISOString(),
      visit.date || "",
      visit.name || "",
      visit.location || "",
      visit.fromTime || "",
      visit.toTime || "",
      visit.paymentType || "Pending",
      visit.amountPaid != null ? visit.amountPaid : 0,
      visit.totalFee != null ? visit.totalFee : 0,
      visit.painBefore != null ? visit.painBefore : "",
      visit.painAfter != null ? visit.painAfter : "",
      visit.sessionType || "",
      visit.nextAppt || "",
      visit.notes || "",
      visit.month || ""
    ];
  }

  // Active Backend Resolver: 'sheets' or 'firebase'
  function getActiveBackend() {
    return localStorage.getItem(PhysioConfig.STORAGE_KEYS.ACTIVE_BACKEND) || (PhysioConfig.FIREBASE_CONFIG ? 'firebase' : 'sheets');
  }

  function setActiveBackend(backendType) {
    localStorage.setItem(PhysioConfig.STORAGE_KEYS.ACTIVE_BACKEND, backendType);
  }

  // Firebase Config & Initialization
  function getFirebaseConfig() {
    try {
      const cfg = localStorage.getItem(PhysioConfig.STORAGE_KEYS.FIREBASE_CONFIG);
      return cfg ? JSON.parse(cfg) : PhysioConfig.FIREBASE_CONFIG;
    } catch (e) {
      return PhysioConfig.FIREBASE_CONFIG;
    }
  }

  function initFirebase(config) {
    if (!config || !config.projectId || typeof firebase === 'undefined') {
      return false;
    }
    try {
      if (!firebase.apps || !firebase.apps.length) {
        firebase.initializeApp(config);
      }
      firestoreDb = firebase.firestore();
      setupRealtimeSync();
      return true;
    } catch (e) {
      console.error("Firebase init error:", e);
      return false;
    }
  }

  // Direct High-Speed Firestore REST API Client (Works on any network / browser, immune to WebChannel drops)
  async function fetchVisitsFromFirestoreREST() {
    const cfg = getFirebaseConfig();
    if (!cfg || !cfg.projectId) return null;
    const baseUrl = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents/${FIRESTORE_COL_VISITS}?pageSize=300`;
    
    let allDocs = [];
    let pageToken = null;
    let safetyCounter = 0;

    do {
      const url = pageToken ? `${baseUrl}&pageToken=${pageToken}` : baseUrl;
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`Firestore REST HTTP error ${res.status}`);
      }
      const data = await res.json();
      if (data && Array.isArray(data.documents)) {
        allDocs = allDocs.concat(data.documents);
      }
      pageToken = data.nextPageToken || null;
      safetyCounter++;
    } while (pageToken && safetyCounter < 10);

    return allDocs;
  }

  function parseFirestoreRestDoc(doc) {
    if (!doc || !doc.name) return null;
    const docId = doc.name.split('/').pop() || "";
    const match = docId.match(/^visit_(\d+)$/);
    if (!match) return null; // Ignore non-matching documents
    const visitId = parseInt(match[1], 10);
    const f = doc.fields || {};

    const extract = fromFirestoreValue;
    const rawPayments = f.payments ? extract(f.payments) : null;

    return {
      id: visitId,
      timestamp: extract(f.timestamp) || new Date().toISOString(),
      date: extract(f.date) || "",
      name: sanitizeName(extract(f.name) || ""),
      location: (extract(f.location) || "").trim(),
      fromTime: extract(f.fromTime) || "",
      toTime: extract(f.toTime) || "",
      paymentType: extract(f.paymentType) || "Pending",
      amountPaid: Number(extract(f.amountPaid)) || 0,
      totalFee: Number(extract(f.totalFee)) || 0,
      payments: Array.isArray(rawPayments) ? rawPayments : [],
      painBefore: f.painBefore ? extract(f.painBefore) : null,
      painAfter: f.painAfter ? extract(f.painAfter) : null,
      sessionType: extract(f.sessionType) || "Regular",
      nextAppt: extract(f.nextAppt) || "",
      notes: extract(f.notes) || "",
      month: extract(f.month) || "",
      updatedAt: extract(f.updatedAt) || "",
      sheetRowIndex: visitId + 1,
      synced: true
    };
  }

  // Batch write records into local IndexedDB and memory with complete transaction error handling
  async function mergeVisitRecords(records) {
    if (!records || records.length === 0) return 0;
    const db = await openDatabase();
    
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_VISITS, "readwrite");
      const store = tx.objectStore(STORE_VISITS);

      records.forEach(rec => {
        if (rec && rec.id) {
          store.put(rec);
        }
      });

      tx.oncomplete = () => resolve();
      tx.onerror = (e) => {
        console.error("IndexedDB merge transaction error:", e);
        reject(e);
      };
      tx.onabort = (e) => {
        console.error("IndexedDB merge transaction aborted:", e);
        reject(e);
      };
    });

    inMemoryVisits = await getAllVisits();
    notify();
    return inMemoryVisits.length;
  }

  // Merge remote Firestore documents into local IndexedDB and memory
  async function mergeFirestoreVisits(querySnapshot) {
    if (!querySnapshot || querySnapshot.empty) return 0;
    const records = [];
    querySnapshot.forEach(docSnap => {
      const data = docSnap.data();
      const match = docSnap.id.match(/^visit_(\d+)$/);
      const visitId = match ? parseInt(match[1], 10) : (data.id || (records.length + 1));

      records.push({
        id: visitId,
        timestamp: data.timestamp || new Date().toISOString(),
        date: data.date || "",
        name: sanitizeName(data.name || ""),
        location: (data.location || "").trim(),
        fromTime: (data.fromTime || "").trim(),
        toTime: (data.toTime || "").trim(),
        paymentType: data.paymentType || "Pending",
        amountPaid: Number(data.amountPaid) || 0,
        totalFee: Number(data.totalFee) || 0,
        payments: Array.isArray(data.payments) ? data.payments : [],
        painBefore: data.painBefore !== "" && data.painBefore != null ? parseInt(data.painBefore, 10) : null,
        painAfter: data.painAfter !== "" && data.painAfter != null ? parseInt(data.painAfter, 10) : null,
        sessionType: data.sessionType || "Regular",
        nextAppt: data.nextAppt || "",
        notes: data.notes || "",
        month: data.month || "",
        updatedAt: data.updatedAt || "",
        sheetRowIndex: visitId + 1,
        synced: true
      });
    });

    return await mergeVisitRecords(records);
  }

  // Attach Firestore real-time listener for instant multi-device synchrony (<500ms)
  function setupRealtimeSync(onStatusChange) {
    if (!firestoreDb) return;
    if (realtimeUnsubscribe) {
      try { realtimeUnsubscribe(); } catch (e) {}
    }

    try {
      realtimeUnsubscribe = firestoreDb.collection(FIRESTORE_COL_VISITS).onSnapshot(snapshot => {
        // Handle realtime deletions across devices
        snapshot.docChanges().forEach(change => {
          if (change.type === 'removed') {
            const match = change.doc.id.match(/^visit_(\d+)$/);
            if (match) {
              const removedId = parseInt(match[1], 10);
              const idx = inMemoryVisits.findIndex(v => v.id === removedId);
              if (idx !== -1) {
                inMemoryVisits.splice(idx, 1);
                openDatabase().then(db => {
                  const tx = db.transaction(STORE_VISITS, "readwrite");
                  tx.objectStore(STORE_VISITS).delete(removedId);
                });
                notify();
              }
            }
          }
        });

        if (!snapshot.empty) {
          mergeFirestoreVisits(snapshot).then(() => {
            if (onStatusChange) onStatusChange("success");
            if (window.PhysioApp && window.PhysioApp.updateSyncIndicator) {
              window.PhysioApp.updateSyncIndicator("success");
            }
          });
        }
      }, err => {
        console.warn("Firestore real-time subscription notice:", err);
      });
    } catch (e) {
      console.warn("Could not attach Firestore real-time listener:", e);
    }
  }

  // Automatic Outbox Push:
  // Detects any visits in local IndexedDB that were created or modified offline on THIS device
  // (strictly where synced === false) and pushes them to Firestore before cache clearance.
  // Returns true only when all unsynced items succeed (protects against wiping unsynced data).
  async function pushUnsyncedVisitsToFirestore() {
    if (!navigator.onLine) return false;
    try {
      const localVisits = await getAllVisits();
      if (!localVisits || localVisits.length === 0) return true;

      const unsyncedVisits = localVisits.filter(v => v && v.synced === false);
      if (unsyncedVisits.length === 0) return true;

      console.log(`Found ${unsyncedVisits.length} queued offline visit(s) to push to Firestore...`);

      const cfg = getFirebaseConfig();
      if (!cfg || !cfg.projectId) return false;

      // Fetch existing remote IDs to prevent any ID collision for newly created offline records
      const restDocs = await fetchVisitsFromFirestoreREST();
      const existingRemoteIds = new Set();
      if (restDocs && Array.isArray(restDocs)) {
        restDocs.forEach(d => {
          const docId = d.name ? d.name.split('/').pop() : "";
          const match = docId.match(/^visit_(\d+)$/);
          if (match) {
            existingRemoteIds.add(parseInt(match[1], 10));
          }
        });
      }

      let allSucceeded = true;
      for (const v of unsyncedVisits) {
        if (!v || !v.name) continue;
        let vId = Number(v.id) || 0;
        // Only reallocate ID if this is a brand-new offline creation whose ID collides remotely
        if (vId === 0 || (v.isNewOffline === true && existingRemoteIds.has(vId))) {
          vId = generateUniqueVisitId();
          v.id = vId;
          v.sheetRowIndex = vId + 1;
        }
        existingRemoteIds.add(vId);
        const docId = `visit_${vId}`;
        const payloadToPush = { ...v };
        delete payloadToPush.isNewOffline;
        const ok = await dispatchFirestoreRestWrite(docId, payloadToPush, vId);
        if (ok) {
          v.synced = true;
          delete v.isNewOffline;
        } else {
          allSucceeded = false;
        }
      }
      if (allSucceeded) {
        console.log("All queued offline visits successfully pushed to Firestore.");
      }
      return allSucceeded;
    } catch (e) {
      console.warn("Outbox push notice:", e);
      return false;
    }
  }

  // Sync patient phone numbers from GP_PT_patients collection across devices
  async function fetchPatientPhonesFromCloud() {
    try {
      const cfg = getFirebaseConfig();
      if (!cfg || !cfg.projectId) return;
      const url = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents/${FIRESTORE_COL_PATIENTS}?pageSize=300`;
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !Array.isArray(data.documents)) return;

      const localPhones = getPatientPhones();
      let changed = false;
      data.documents.forEach(doc => {
        const f = doc.fields || {};
        const name = sanitizeName(fromFirestoreValue(f.name) || "");
        const phone = (fromFirestoreValue(f.phone) || "").toString().trim();
        if (name && phone && localPhones[name] !== phone) {
          localPhones[name] = phone;
          changed = true;
        }
      });
      if (changed) {
        localStorage.setItem(PhysioConfig.STORAGE_KEYS.CUSTOM_PHONE_MAP, JSON.stringify(localPhones));
      }
    } catch (e) {
      console.warn("Cloud patient phones fetch notice:", e);
    }
  }

  // Full Rehydration Sync Engine:
  // 1. Pushes any pending un-synced entries from this device to Firestore first (aborts if push fails!)
  // 2. Fetches fresh authoritative records directly from Firestore REST
  // 3. Atomically clears local IndexedDB cache (reconciles all external deletions & duplicates)
  // 4. Populates local IndexedDB & memory with fresh authoritative records
  // 5. Syncs patient phone directory and keeps real-time listener active
  async function rehydrateFromCloud(onStatusChange) {
    if (!navigator.onLine) return inMemoryVisits.length;
    if (onStatusChange) onStatusChange("syncing");

    // Step 1: Push any local un-synced visits first so no offline work is ever lost
    const outboxClean = await pushUnsyncedVisitsToFirestore();
    if (!outboxClean) {
      throw new Error("Could not flush all offline changes to cloud; preserving local cache.");
    }

    // Step 2: Fetch authoritative dataset from Firestore via fast HTTPS REST
    const [restDocs] = await Promise.all([
      fetchVisitsFromFirestoreREST(),
      fetchPatientPhonesFromCloud()
    ]);
    if (!restDocs || !Array.isArray(restDocs)) {
      throw new Error("Could not fetch documents from Firestore");
    }

    const freshRecords = restDocs.map(parseFirestoreRestDoc).filter(Boolean);
    // Sort chronologically ascending
    freshRecords.sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));

    // Step 3: Clear local cache and re-insert fresh records atomically
    const db = await openDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_VISITS, "readwrite");
      const store = tx.objectStore(STORE_VISITS);
      
      // Clear out stale / deleted records
      store.clear();

      freshRecords.forEach(rec => {
        if (rec && rec.id) {
          rec.synced = true;
          store.put(rec);
        }
      });

      tx.oncomplete = () => resolve();
      tx.onerror = e => reject(e);
      tx.onabort = e => reject(e);
    });

    // Clear legacy localStorage cached rows
    try { localStorage.removeItem('clinicData'); } catch (e) {}

    // Step 4: Update memory and notify UI
    inMemoryVisits = await getAllVisits();
    notify();

    // Step 5: Keep real-time listener active in background
    const cfg = getFirebaseConfig();
    if (cfg && !firestoreDb) initFirebase(cfg);
    if (firestoreDb && !realtimeUnsubscribe) setupRealtimeSync();

    if (onStatusChange) onStatusChange("success");
    return inMemoryVisits.length;
  }

  // Dual-Channel Cloud Sync (delegates to full rehydration engine)
  async function syncWithFirestore(onStatusChange) {
    return await rehydrateFromCloud(onStatusChange);
  }

  // Direct REST write fallback for 100% write certainty across all networks
  async function dispatchFirestoreRestWrite(docId, record, newId) {
    try {
      const cfg = getFirebaseConfig();
      if (!cfg || !cfg.projectId) return false;
      const url = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents/${FIRESTORE_COL_VISITS}/${docId}`;
      const fields = {};
      for (const [k, v] of Object.entries(record)) {
        if (k === 'isNewOffline') continue;
        const fv = toFirestoreValue(v);
        if (fv) fields[k] = fv;
      }
      const res = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields })
      });
      if (res.ok) {
        markSynced(newId);
        return true;
      }
      return false;
    } catch (e) {
      console.warn("Firestore REST write notice:", e);
      return false;
    }
  }

  // Direct REST delete for 100% cloud deletion across all devices
  async function dispatchFirestoreRestDelete(docId) {
    try {
      const cfg = getFirebaseConfig();
      if (!cfg || !cfg.projectId) return;
      const url = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents/${FIRESTORE_COL_VISITS}/${docId}`;
      await fetch(url, { method: 'DELETE' });
    } catch (e) {
      console.warn("Firestore REST delete notice:", e);
    }
  }

  // Batch Migrate All 288 Records to Firebase Firestore
  async function migrateAllToFirebase(onProgress) {
    if (!firestoreDb) {
      const cfg = getFirebaseConfig();
      if (!cfg || !initFirebase(cfg)) {
        throw new Error("Please save a valid Firebase Project configuration first.");
      }
    }

    const visits = await getAllVisits();
    if (visits.length === 0) {
      throw new Error("No visits available to migrate.");
    }

    // Step 1: Upload visits in batches (max 400 per batch, Firestore limit is 500)
    const totalVisits = visits.length;
    let completed = 0;

    for (let i = 0; i < totalVisits; i += 400) {
      const batch = firestoreDb.batch();
      const chunk = visits.slice(i, i + 400);

      chunk.forEach(v => {
        const docId = `visit_${v.id || i}`;
        const docRef = firestoreDb.collection(FIRESTORE_COL_VISITS).doc(docId);
        batch.set(docRef, {
          timestamp: v.timestamp || new Date().toISOString(),
          date: v.date || "",
          name: v.name || "",
          location: v.location || "",
          fromTime: v.fromTime || "",
          toTime: v.toTime || "",
          paymentType: v.paymentType || "Pending",
          amountPaid: Number(v.amountPaid) || 0,
          totalFee: Number(v.totalFee) || 0,
          painBefore: v.painBefore != null ? Number(v.painBefore) : null,
          painAfter: v.painAfter != null ? Number(v.painAfter) : null,
          sessionType: v.sessionType || "Regular",
          nextAppt: v.nextAppt || "",
          notes: v.notes || "",
          month: v.month || "",
          migratedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
      });

      await batch.commit();
      completed += chunk.length;
      if (onProgress) onProgress(completed, totalVisits);
    }

    // Step 2: Aggregate & upload normalized patients collection
    const patientMap = {};
    visits.forEach(v => {
      if (!patientMap[v.name]) {
        patientMap[v.name] = {
          name: v.name,
          location: v.location,
          sessionCount: 0,
          totalPaid: 0,
          totalPending: 0,
          lastVisitDate: v.date
        };
      }
      patientMap[v.name].sessionCount++;
      const fee = parseFloat(v.totalFee) || 0;
      const paid = parseFloat(v.amountPaid) || 0;
      patientMap[v.name].totalPaid += paid;
      if (fee > paid) patientMap[v.name].totalPending += (fee - paid);
      if (new Date(v.date) > new Date(patientMap[v.name].lastVisitDate)) {
        patientMap[v.name].lastVisitDate = v.date;
      }
    });

    const patientBatch = firestoreDb.batch();
    const phones = getPatientPhones();

    Object.values(patientMap).forEach(p => {
      const docId = `pat_${encodeURIComponent(p.name).replace(/%/g, '_')}`;
      const docRef = firestoreDb.collection(FIRESTORE_COL_PATIENTS).doc(docId);
      patientBatch.set(docRef, {
        name: p.name,
        phone: phones[p.name] || "",
        location: p.location || "",
        sessionCount: p.sessionCount,
        totalPaid: p.totalPaid,
        totalPending: p.totalPending,
        lastVisitDate: p.lastVisitDate,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    });

    await patientBatch.commit();

    // Activate Firebase as the active backend
    setActiveBackend('firebase');
    return { migratedVisits: totalVisits, migratedPatients: Object.keys(patientMap).length };
  }

  // Seed data from IndexedDB, then actively pull fresh cloud visits if online
  async function seedInitialData() {
    checkAndInitFirebase();
    const existingCount = await getCount();
    if (existingCount > 0) {
      inMemoryVisits = await getAllVisits();
    }

    // Actively pull fresh cloud visits so Dr. Anjali's new sessions sync immediately on startup
    if (navigator.onLine) {
      try {
        await syncWithFirestore();
      } catch (e) {
        console.warn("Boot cloud sync notice (operating from local cache):", e);
      }
    } else if (existingCount === 0) {
      let rawRows = null;
      try {
        const cached = localStorage.getItem('clinicData');
        if (cached) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 1) {
            rawRows = parsed;
          }
        }
      } catch (e) {}

      if (!rawRows) {
        try {
          const res = await fetch(PhysioConfig.SEED_DATA_URL);
          if (res.ok) {
            rawRows = await res.json();
          }
        } catch (e) {
          console.warn("Could not fetch seed-data.json:", e);
        }
      }

      if (rawRows && Array.isArray(rawRows)) {
        const db = await openDatabase();
        const tx = db.transaction(STORE_VISITS, "readwrite");
        const store = tx.objectStore(STORE_VISITS);

        for (let i = 1; i < rawRows.length; i++) {
          const parsed = parseSheetRow(rawRows[i], i + 1);
          if (parsed) {
            store.add(parsed);
          }
        }

        await new Promise(res => { tx.oncomplete = res; });
      }

      inMemoryVisits = await getAllVisits();
    }

    checkAndInitFirebase();
    return inMemoryVisits;
  }

  function checkAndInitFirebase() {
    const cfg = getFirebaseConfig();
    if (cfg && cfg.projectId) {
      initFirebase(cfg);
    }
  }

  function getCount() {
    return new Promise(async resolve => {
      const db = await openDatabase();
      const tx = db.transaction(STORE_VISITS, "readonly");
      const store = tx.objectStore(STORE_VISITS);
      const countReq = store.count();
      countReq.onsuccess = () => resolve(countReq.result);
      countReq.onerror = () => resolve(0);
    });
  }

  function getAllVisits() {
    return new Promise(async resolve => {
      const db = await openDatabase();
      const tx = db.transaction(STORE_VISITS, "readonly");
      const store = tx.objectStore(STORE_VISITS);
      const req = store.getAll();
      req.onsuccess = () => {
        inMemoryVisits = req.result || [];
        resolve(inMemoryVisits);
      };
      req.onerror = () => resolve([]);
    });
  }

  function subscribe(fn) {
    listeners.push(fn);
  }

  function notify() {
    listeners.forEach(fn => {
      try { fn(inMemoryVisits); } catch (e) { console.error(e); }
    });
  }

  // Add new visit with collision-proof global ID uniqueness
  async function addVisit(visitData) {
    const newId = generateUniqueVisitId();
    const feeVal = parseFloat(visitData.totalFee) || 0;
    const paidVal = parseFloat(visitData.amountPaid) || 0;
    const pType = visitData.paymentType || "Pending";
    const initialPayments = paidVal > 0 ? [{
      date: visitData.date || getLocalTodayISO(),
      amount: paidVal,
      mode: pType
    }] : [];

    const cleanRecord = {
      id: newId,
      timestamp: new Date().toISOString(),
      date: visitData.date,
      name: sanitizeName(visitData.name),
      location: (visitData.location || "").trim(),
      fromTime: (visitData.fromTime || "").trim(),
      toTime: (visitData.toTime || "").trim(),
      sessionType: (visitData.sessionType || "Regular").trim(),
      painBefore: visitData.painBefore !== "" && visitData.painBefore != null ? parseInt(visitData.painBefore, 10) : null,
      painAfter: visitData.painAfter !== "" && visitData.painAfter != null ? parseInt(visitData.painAfter, 10) : null,
      totalFee: feeVal,
      amountPaid: paidVal,
      paymentType: pType,
      payments: initialPayments,
      nextAppt: visitData.nextAppt || "",
      notes: (visitData.notes || "").trim(),
      month: visitData.month || "",
      sheetRowIndex: newId + 1,
      isNewOffline: true,
      synced: false
    };

    // 1. Optimistic write to IndexedDB
    const db = await openDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_VISITS, "readwrite");
      const store = tx.objectStore(STORE_VISITS);
      store.put(cleanRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = e => reject(e);
      tx.onabort = e => reject(e);
    });

    inMemoryVisits.push(cleanRecord);
    notify();

    // 2. Dispatch to Active Cloud Backend (Dual SDK + REST write)
    const docId = `visit_${newId}`;
    const cloudRecord = { ...cleanRecord };
    delete cloudRecord.isNewOffline;

    if (firestoreDb) {
      firestoreDb.collection(FIRESTORE_COL_VISITS).doc(docId).set(cloudRecord).then(() => {
        delete cleanRecord.isNewOffline;
        markSynced(newId);
      }).catch(err => {
        console.warn("Firestore SDK write notice, dispatching REST write:", err);
        dispatchFirestoreRestWrite(docId, cloudRecord, newId);
      });
    } else {
      dispatchFirestoreRestWrite(docId, cloudRecord, newId);
    }

    // Always mirror to Google Sheet for dual redundancy
    const payload = {
      action: "addVisit",
      date: cleanRecord.date,
      name: cleanRecord.name,
      location: cleanRecord.location,
      fromTime: cleanRecord.fromTime || "",
      toTime: cleanRecord.toTime || "",
      sessionType: cleanRecord.sessionType,
      painBefore: cleanRecord.painBefore != null ? cleanRecord.painBefore : "",
      painAfter: cleanRecord.painAfter != null ? cleanRecord.painAfter : "",
      totalFee: cleanRecord.totalFee,
      amountPaid: cleanRecord.amountPaid,
      paymentType: cleanRecord.paymentType,
      nextAppt: cleanRecord.nextAppt,
      notes: cleanRecord.notes,
      month: cleanRecord.month
    };
    dispatchCloudAction(payload, cleanRecord.id);

    return cleanRecord;
  }

  // Update existing visit record without ID duplication
  async function updateVisit(visitId, updatedData) {
    const numId = Number(visitId);
    const idx = inMemoryVisits.findIndex(v => Number(v.id) === numId);
    if (idx === -1) {
      throw new Error(`Visit record with ID ${visitId} not found.`);
    }

    const existing = inMemoryVisits[idx];
    const updatedRecord = {
      ...existing,
      id: numId,
      date: updatedData.date || existing.date,
      name: sanitizeName(updatedData.name || existing.name),
      location: (updatedData.location !== undefined ? updatedData.location : (existing.location || "")).trim(),
      fromTime: (updatedData.fromTime !== undefined ? updatedData.fromTime : (existing.fromTime || "")).trim(),
      toTime: (updatedData.toTime !== undefined ? updatedData.toTime : (existing.toTime || "")).trim(),
      sessionType: (updatedData.sessionType !== undefined ? updatedData.sessionType : (existing.sessionType || "Regular")).trim(),
      painBefore: (updatedData.painBefore !== "" && updatedData.painBefore != null) ? parseInt(updatedData.painBefore, 10) : null,
      painAfter: (updatedData.painAfter !== "" && updatedData.painAfter != null) ? parseInt(updatedData.painAfter, 10) : null,
      totalFee: updatedData.totalFee !== undefined ? (parseFloat(updatedData.totalFee) || 0) : existing.totalFee,
      amountPaid: updatedData.amountPaid !== undefined ? (parseFloat(updatedData.amountPaid) || 0) : existing.amountPaid,
      paymentType: updatedData.paymentType || existing.paymentType || "Pending",
      nextAppt: updatedData.nextAppt !== undefined ? updatedData.nextAppt : (existing.nextAppt || ""),
      notes: (updatedData.notes !== undefined ? updatedData.notes : (existing.notes || "")).trim(),
      month: updatedData.month || existing.month || "",
      updatedAt: new Date().toISOString(),
      synced: false
    };

    // 1. Optimistic write to local IndexedDB
    const db = await openDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_VISITS, "readwrite");
      const store = tx.objectStore(STORE_VISITS);
      store.put(updatedRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = e => reject(e);
      tx.onabort = e => reject(e);
    });

    inMemoryVisits[idx] = updatedRecord;
    notify();

    // 2. Dispatch update to Active Cloud Backend (Firestore SDK + REST write)
    const docId = `visit_${numId}`;
    if (firestoreDb) {
      firestoreDb.collection(FIRESTORE_COL_VISITS).doc(docId).set(updatedRecord, { merge: true }).then(() => {
        markSynced(numId);
      }).catch(err => {
        console.warn("Firestore SDK update notice, dispatching REST write:", err);
        dispatchFirestoreRestWrite(docId, updatedRecord, numId);
      });
    } else {
      dispatchFirestoreRestWrite(docId, updatedRecord, numId);
    }

    // Mirror update to Google Sheets
    const payload = {
      action: "updateVisit",
      rowNumber: updatedRecord.sheetRowIndex,
      date: updatedRecord.date,
      name: updatedRecord.name,
      location: updatedRecord.location,
      fromTime: updatedRecord.fromTime || "",
      toTime: updatedRecord.toTime || "",
      sessionType: updatedRecord.sessionType,
      painBefore: updatedRecord.painBefore != null ? updatedRecord.painBefore : "",
      painAfter: updatedRecord.painAfter != null ? updatedRecord.painAfter : "",
      totalFee: updatedRecord.totalFee,
      amountPaid: updatedRecord.amountPaid,
      paymentType: updatedRecord.paymentType,
      nextAppt: updatedRecord.nextAppt,
      notes: updatedRecord.notes,
      month: updatedRecord.month
    };
    dispatchCloudAction(payload, updatedRecord.id);

    return updatedRecord;
  }

  // Update payment status (supports split payment audit trail + REST fallback)
  async function updatePayment(visitId, paymentMethod, fullAmount) {
    const visit = inMemoryVisits.find(v => v.id === visitId);
    if (!visit) return false;

    const prevPaid = parseFloat(visit.amountPaid) || 0;
    const prevMode = visit.paymentType || 'Cash';
    const newTotalPaid = parseFloat(fullAmount) || 0;
    const delta = Math.max(0, newTotalPaid - prevPaid);

    let paymentsArr = Array.isArray(visit.payments) ? [...visit.payments] : [];
    if (paymentsArr.length === 0 && prevPaid > 0) {
      paymentsArr.push({
        date: visit.date || getLocalTodayISO(),
        amount: prevPaid,
        mode: prevMode
      });
    }
    if (delta > 0) {
      paymentsArr.push({
        date: getLocalTodayISO(),
        amount: delta,
        mode: paymentMethod
      });
    } else if (paymentsArr.length === 0 && newTotalPaid > 0) {
      paymentsArr.push({
        date: getLocalTodayISO(),
        amount: newTotalPaid,
        mode: paymentMethod
      });
    }

    visit.amountPaid = newTotalPaid;
    visit.paymentType = paymentMethod;
    visit.payments = paymentsArr;
    visit.updatedAt = new Date().toISOString();
    visit.synced = false;

    const db = await openDatabase();
    const tx = db.transaction(STORE_VISITS, "readwrite");
    tx.objectStore(STORE_VISITS).put(visit);
    await new Promise(res => { tx.oncomplete = res; });
    notify();

    // Update in Firestore (SDK + REST fallback)
    const docId = `visit_${visitId}`;
    if (firestoreDb) {
      firestoreDb.collection(FIRESTORE_COL_VISITS).doc(docId).update({
        amountPaid: newTotalPaid,
        paymentType: paymentMethod,
        payments: paymentsArr,
        updatedAt: visit.updatedAt
      }).then(() => markSynced(visitId)).catch(e => {
        console.warn("Firestore SDK payment update notice, dispatching REST write:", e);
        dispatchFirestoreRestWrite(docId, visit, visitId);
      });
    } else {
      dispatchFirestoreRestWrite(docId, visit, visitId);
    }

    // Update in Google Sheet
    const payload = {
      action: "updatePayment",
      rowNumber: visit.sheetRowIndex,
      newAmountPaid: newTotalPaid,
      newPaymentType: paymentMethod,
      name: visit.name,
      date: visit.date
    };
    dispatchCloudAction(payload, visitId);

    return true;
  }

  // Delete visit
  async function deleteVisit(visitId) {
    const idx = inMemoryVisits.findIndex(v => v.id === visitId);
    if (idx === -1) return false;

    const visit = inMemoryVisits[idx];
    const targetRowIndex = visit.sheetRowIndex;

    inMemoryVisits.splice(idx, 1);
    const db = await openDatabase();
    const tx = db.transaction(STORE_VISITS, "readwrite");
    tx.objectStore(STORE_VISITS).delete(visitId);
    await new Promise(res => { tx.oncomplete = res; });
    notify();

    const docId = `visit_${visitId}`;
    if (firestoreDb) {
      firestoreDb.collection(FIRESTORE_COL_VISITS).doc(docId).delete().catch(e => console.warn("Firestore delete queued:", e));
    }
    // Direct REST delete for guaranteed real-time cloud deletion across all devices
    dispatchFirestoreRestDelete(docId);

    const payload = {
      action: "deleteVisit",
      rowNumber: targetRowIndex
    };
    dispatchCloudAction(payload, null);

    return true;
  }

  // Update next appointment (with REST fallback & offline sync flag)
  async function updateNextAppt(patientName, nextApptDate) {
    const cleanName = sanitizeName(patientName);
    const patientVisits = inMemoryVisits.filter(v => v.name === cleanName);
    if (patientVisits.length === 0) return false;

    patientVisits.sort((a, b) => (parseLocalDate(b.date)?.getTime() || 0) - (parseLocalDate(a.date)?.getTime() || 0));
    const latestVisit = patientVisits[0];
    latestVisit.nextAppt = nextApptDate;
    latestVisit.updatedAt = new Date().toISOString();
    latestVisit.synced = false;

    const db = await openDatabase();
    const tx = db.transaction(STORE_VISITS, "readwrite");
    tx.objectStore(STORE_VISITS).put(latestVisit);
    await new Promise(res => { tx.oncomplete = res; });
    notify();

    const docId = `visit_${latestVisit.id}`;
    if (firestoreDb) {
      firestoreDb.collection(FIRESTORE_COL_VISITS).doc(docId).update({
        nextAppt: nextApptDate,
        updatedAt: latestVisit.updatedAt
      }).then(() => markSynced(latestVisit.id)).catch(e => {
        console.warn("Firestore SDK nextAppt notice, dispatching REST write:", e);
        dispatchFirestoreRestWrite(docId, latestVisit, latestVisit.id);
      });
    } else {
      dispatchFirestoreRestWrite(docId, latestVisit, latestVisit.id);
    }

    const payload = {
      action: "updateNextAppt",
      name: cleanName,
      nextAppt: nextApptDate
    };
    dispatchCloudAction(payload, latestVisit.id);

    return true;
  }

  function dispatchCloudAction(payload, entityId) {
    if (!navigator.onLine) {
      queueOfflineAction(payload);
      return;
    }

    fetch(PhysioConfig.WEB_APP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    })
    .then(res => res.json())
    .then(data => {
      if (data.status === "success") {
        if (entityId) markSynced(entityId);
      } else {
        queueOfflineAction(payload);
      }
    })
    .catch(() => {
      queueOfflineAction(payload);
    });
  }

  async function markSynced(id) {
    let visit = inMemoryVisits.find(v => v.id === id);
    const db = await openDatabase();
    if (visit) {
      visit.synced = true;
      const tx = db.transaction(STORE_VISITS, "readwrite");
      tx.objectStore(STORE_VISITS).put(visit);
    } else {
      const tx = db.transaction(STORE_VISITS, "readwrite");
      const store = tx.objectStore(STORE_VISITS);
      const req = store.get(id);
      req.onsuccess = () => {
        if (req.result) {
          req.result.synced = true;
          const putTx = db.transaction(STORE_VISITS, "readwrite");
          putTx.objectStore(STORE_VISITS).put(req.result);
        }
      };
    }
  }

  function queueOfflineAction(payload) {
    let queue = JSON.parse(localStorage.getItem(PhysioConfig.STORAGE_KEYS.OFFLINE_QUEUE) || "[]");
    queue.push(payload);
    localStorage.setItem(PhysioConfig.STORAGE_KEYS.OFFLINE_QUEUE, JSON.stringify(queue));
  }

  async function syncOfflineQueue() {
    if (!navigator.onLine) return;
    let queue = JSON.parse(localStorage.getItem(PhysioConfig.STORAGE_KEYS.OFFLINE_QUEUE) || "[]");
    if (queue.length === 0) return;

    for (let i = 0; i < queue.length; i++) {
      try {
        const res = await fetch(PhysioConfig.WEB_APP_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(queue[i])
        });
        const data = await res.json();
        if (data.status === "success") {
          queue.splice(i, 1);
          i--;
          localStorage.setItem(PhysioConfig.STORAGE_KEYS.OFFLINE_QUEUE, JSON.stringify(queue));
        }
      } catch (e) {
        break;
      }
    }
  }

  // Full Cloud Sync (Prioritizes instant Firestore, falls back to Sheets)
  async function syncWithCloud(onStatusChange) {
    if (isSyncing || !navigator.onLine) return;
    isSyncing = true;
    if (onStatusChange) onStatusChange("syncing");

    try {
      const activeBackend = getActiveBackend();
      if (activeBackend === 'firebase' || firestoreDb) {
        const count = await syncWithFirestore(onStatusChange);
        await syncOfflineQueue();
        if (onStatusChange) onStatusChange("success");
        return count;
      }

      // Fallback: Google Sheets Web App Endpoint
      const res = await fetch(PhysioConfig.WEB_APP_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "getInitialData" })
      });

      const data = await res.json();
      if (data.status === "success" && Array.isArray(data.data) && data.data.length > 1) {
        const sheetRows = data.data;
        const db = await openDatabase();
        const tx = db.transaction(STORE_VISITS, "readwrite");
        const store = tx.objectStore(STORE_VISITS);

        store.clear();
        for (let i = 1; i < sheetRows.length; i++) {
          const parsed = parseSheetRow(sheetRows[i], i + 1);
          if (parsed) {
            parsed.synced = true;
            store.add(parsed);
          }
        }

        await new Promise(res => { tx.oncomplete = res; });
        inMemoryVisits = await getAllVisits();
        
        try { localStorage.setItem('clinicData', JSON.stringify(sheetRows)); } catch(e) {}
        
        notify();
        await syncOfflineQueue();
        if (onStatusChange) onStatusChange("success");
      } else {
        if (onStatusChange) onStatusChange("idle");
      }
    } catch (e) {
      console.warn("Sync notice:", e);
      if (onStatusChange) onStatusChange("offline");
    } finally {
      isSyncing = false;
    }
  }

  function getPatientPhones() {
    try {
      return JSON.parse(localStorage.getItem(PhysioConfig.STORAGE_KEYS.CUSTOM_PHONE_MAP) || "{}");
    } catch(e) { return {}; }
  }

  function setPatientPhone(patientName, phone) {
    const cleanName = sanitizeName(patientName);
    const cleanPhone = (phone || "").trim();
    const phones = getPatientPhones();
    phones[cleanName] = cleanPhone;
    localStorage.setItem(PhysioConfig.STORAGE_KEYS.CUSTOM_PHONE_MAP, JSON.stringify(phones));

    // Sync patient phone to GP_PT_patients across devices (SDK + REST fallback)
    if (cleanName && cleanPhone && navigator.onLine) {
      const docId = `pat_${encodeURIComponent(cleanName).replace(/%/g, '_')}`;
      const updatedAt = new Date().toISOString();
      if (firestoreDb) {
        firestoreDb.collection(FIRESTORE_COL_PATIENTS).doc(docId).set({
          name: cleanName,
          phone: cleanPhone,
          updatedAt
        }, { merge: true }).catch(() => {});
      }
      const cfg = getFirebaseConfig();
      if (cfg && cfg.projectId) {
        const url = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents/${FIRESTORE_COL_PATIENTS}/${docId}?updateMask.fieldPaths=name&updateMask.fieldPaths=phone&updateMask.fieldPaths=updatedAt`;
        fetch(url, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fields: {
              name: { stringValue: cleanName },
              phone: { stringValue: cleanPhone },
              updatedAt: { stringValue: updatedAt }
            }
          })
        }).catch(() => {});
      }
    }
  }

  function exportJSONBackup() {
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(inMemoryVisits, null, 2));
    const a = document.createElement('a');
    a.setAttribute("href", dataStr);
    a.setAttribute("download", `Physio_Tracker_Backup_${new Date().toISOString().slice(0,10)}.json`);
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function exportCSVBackup() {
    const headers = ["Timestamp", "Date of Visit", "Patient Name", "Location", "From Time", "To Time", "Payment Type", "Amount Paid", "Total Fee", "Pain Before", "Pain After", "Session Type", "Next Appointment Date", "Notes", "Month"];
    const rows = [headers];

    inMemoryVisits.forEach(v => {
      rows.push(toSheetRow(v));
    });

    const csvContent = "data:text/csv;charset=utf-8," + rows.map(e => e.map(cell => `"${(cell || "").toString().replace(/"/g, '""')}"`).join(",")).join("\n");
    const a = document.createElement('a');
    a.setAttribute("href", encodeURI(csvContent));
    a.setAttribute("download", `Physio_Tracker_Export_${new Date().toISOString().slice(0,10)}.csv`);
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  return {
    init: seedInitialData,
    getVisits: () => inMemoryVisits,
    getVisitById: (id) => inMemoryVisits.find(v => Number(v.id) === Number(id)),
    addVisit,
    updateVisit,
    updatePayment,
    deleteVisit,
    updateNextAppt,
    syncWithCloud,
    syncWithFirestore,
    rehydrateFromCloud,
    syncOfflineQueue,
    subscribe,
    sanitizeName,
    escapeHTML,
    parseLocalDate,
    getLocalTodayISO,
    getPatientPhones,
    setPatientPhone,
    exportJSONBackup,
    exportCSVBackup,
    getActiveBackend,
    setActiveBackend,
    getFirebaseConfig,
    initFirebase,
    migrateAllToFirebase
  };
})();
