/**
 * Dr. Anjali Vishwakarma - Physiotherapy & Rehabilitation Clinic
 * Two-Layer Clinic Security:
 *   1. Firebase Email/Password Authentication (Cloud Security Boundary)
 *   2. Salted SHA-256 4-Digit Quick PIN (Local Device Unlock)
 */

window.PhysioAuth = (function() {
  const PIN_SALT = "GP_PT_CLINIC_SALT_v1:";
  let currentUser = null;
  let currentName = null;
  let currentRole = "Doctor";
  let authReadyResolved = false;
  let authReadyPromise = null;

  function init() {
    return checkSession();
  }

  function checkSession() {
    const savedUser = localStorage.getItem(PhysioConfig.STORAGE_KEYS.CURRENT_USER);
    const savedName = localStorage.getItem(PhysioConfig.STORAGE_KEYS.CURRENT_NAME);
    const savedRole = localStorage.getItem(PhysioConfig.STORAGE_KEYS.CURRENT_ROLE);

    if (savedUser) {
      currentUser = savedUser;
      currentName = savedName || "Dr. Anjali Vishwakarma";
      currentRole = savedRole || "Doctor";
      return { username: currentUser, name: currentName, role: currentRole };
    }
    return null;
  }

  function ensureFirebase() {
    if (typeof firebase !== 'undefined' && PhysioConfig.FIREBASE_CONFIG && PhysioConfig.FIREBASE_CONFIG.projectId) {
      try {
        if (!firebase.apps || !firebase.apps.length) {
          firebase.initializeApp(PhysioConfig.FIREBASE_CONFIG);
        }
        return firebase.apps.length > 0;
      } catch (e) {
        console.warn("Firebase app init check:", e);
      }
    }
    return false;
  }

  function waitForAuthReady(timeoutMs = 2500) {
    if (!ensureFirebase() || typeof firebase.auth !== 'function') {
      return Promise.resolve(null);
    }
    if (authReadyResolved) {
      return Promise.resolve(firebase.auth().currentUser);
    }
    if (!authReadyPromise) {
      authReadyPromise = new Promise(resolve => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            authReadyResolved = true;
            resolve(firebase.auth().currentUser);
          }
        }, timeoutMs);

        const unsub = firebase.auth().onAuthStateChanged(user => {
          if (!settled) {
            settled = true;
            authReadyResolved = true;
            clearTimeout(timer);
            try { unsub(); } catch (e) {}
            resolve(user);
          }
        });
      });
    }
    return authReadyPromise;
  }

  function getCurrentFirebaseUser() {
    if (!ensureFirebase() || typeof firebase.auth !== 'function') return null;
    return firebase.auth().currentUser;
  }

  function isCloudAuthenticated() {
    return !!getCurrentFirebaseUser();
  }

  async function getIdToken() {
    const user = getCurrentFirebaseUser();
    if (!user) return null;
    try {
      return await user.getIdToken();
    } catch (e) {
      console.warn("Could not retrieve Firebase ID token:", e);
      return null;
    }
  }

  async function signInWithEmail(email, password) {
    if (!ensureFirebase() || typeof firebase.auth !== 'function') {
      throw new Error("Firebase Authentication SDK is unavailable.");
    }
    const cleanEmail = (email || "").trim();
    if (!cleanEmail || !password) {
      throw new Error("Please enter both clinic email and password.");
    }
    const cred = await firebase.auth().signInWithEmailAndPassword(cleanEmail, password);
    const user = cred.user;
    const displayName = (user && user.displayName) || PhysioConfig.CLINIC_NAME || "Dr. Anjali Vishwakarma";
    return setSession(user ? user.uid : "clinic_user", displayName, "Doctor");
  }

  // Salted SHA-256 PIN hashing via Web Crypto API
  async function hashPin(pin) {
    const cleanPin = (pin || "").toString().trim();
    const input = PIN_SALT + cleanPin;
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
      const data = new TextEncoder().encode(input);
      const digest = await crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(digest))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
    }
    // Fallback deterministic hash only if SubtleCrypto is unavailable
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'fb_' + (h >>> 0).toString(16).padStart(8, '0');
  }

  async function getAuthHeaders() {
    const token = await getIdToken();
    if (token) {
      return { Authorization: `Bearer ${token}` };
    }
    return {};
  }

  /**
   * Fetch authorized PIN hash:
   * 1. Firestore SDK (clinic_meta/security -> pinHash, or migrates legacy pin)
   * 2. Firestore REST API (authenticated with Bearer token when signed in)
   * 3. LocalStorage cached PIN_HASH
   */
  async function fetchAuthorizedPinHash() {
    if (navigator.onLine) {
      try {
        if (ensureFirebase()) {
          const db = firebase.firestore();
          const docSnap = await db.collection("clinic_meta").doc("security").get();
          if (docSnap.exists) {
            const data = docSnap.data() || {};
            if (data.pinHash) {
              const hash = String(data.pinHash).trim();
              localStorage.setItem(PhysioConfig.STORAGE_KEYS.PIN_HASH, hash);
              localStorage.removeItem(PhysioConfig.STORAGE_KEYS.SECURE_PIN);
              return hash;
            }
            if (data.pin) {
              const legacyHash = await hashPin(data.pin);
              localStorage.setItem(PhysioConfig.STORAGE_KEYS.PIN_HASH, legacyHash);
              localStorage.removeItem(PhysioConfig.STORAGE_KEYS.SECURE_PIN);
              // Upgrade legacy plaintext PIN document to hashed-only
              savePinHashToCloud(legacyHash).catch(() => {});
              return legacyHash;
            }
          }
        }
      } catch (e) {
        console.warn("Firestore SDK PIN check notice:", e);
      }

      try {
        const projectId = PhysioConfig.FIREBASE_CONFIG.projectId;
        const headers = await getAuthHeaders();
        const res = await fetch(
          `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/clinic_meta/security`,
          { cache: 'no-store', headers }
        );
        if (res.ok) {
          const data = await res.json();
          const fields = data && data.fields ? data.fields : {};
          if (fields.pinHash && fields.pinHash.stringValue) {
            const hash = fields.pinHash.stringValue.trim();
            localStorage.setItem(PhysioConfig.STORAGE_KEYS.PIN_HASH, hash);
            localStorage.removeItem(PhysioConfig.STORAGE_KEYS.SECURE_PIN);
            return hash;
          }
          if (fields.pin && fields.pin.stringValue) {
            const legacyHash = await hashPin(fields.pin.stringValue);
            localStorage.setItem(PhysioConfig.STORAGE_KEYS.PIN_HASH, legacyHash);
            localStorage.removeItem(PhysioConfig.STORAGE_KEYS.SECURE_PIN);
            return legacyHash;
          }
        }
      } catch (e) {
        console.warn("Firestore REST PIN check notice:", e);
      }
    }

    const cachedHash = localStorage.getItem(PhysioConfig.STORAGE_KEYS.PIN_HASH);
    if (cachedHash) return cachedHash.trim();

    // Migrate any legacy localStorage plaintext PIN on-device
    const legacyLocalPin = localStorage.getItem(PhysioConfig.STORAGE_KEYS.SECURE_PIN);
    if (legacyLocalPin) {
      const migratedHash = await hashPin(legacyLocalPin);
      localStorage.setItem(PhysioConfig.STORAGE_KEYS.PIN_HASH, migratedHash);
      localStorage.removeItem(PhysioConfig.STORAGE_KEYS.SECURE_PIN);
      return migratedHash;
    }

    return null;
  }

  async function savePinHashToCloud(pinHash) {
    const cleanHash = (pinHash || "").toString().trim();
    if (!cleanHash) return;
    let synced = false;

    try {
      if (ensureFirebase()) {
        const db = firebase.firestore();
        await db.collection("clinic_meta").doc("security").set({
          pinHash: cleanHash,
          pin: firebase.firestore.FieldValue.delete(),
          updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
          clinicName: PhysioConfig.CLINIC_NAME || "Dr. Anjali Vishwakarma"
        }, { merge: true });
        synced = true;
      }
    } catch (e) {
      console.warn("Firestore SDK PIN hash save notice:", e);
    }

    if (!synced) {
      try {
        const projectId = PhysioConfig.FIREBASE_CONFIG.projectId;
        const authHeaders = await getAuthHeaders();
        await fetch(
          `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/clinic_meta/security?updateMask.fieldPaths=pinHash`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify({
              fields: {
                pinHash: { stringValue: cleanHash }
              }
            })
          }
        );
      } catch (e) {
        console.warn("REST PIN hash patch notice:", e);
      }
    }
  }

  async function hasConfiguredPin() {
    const h = await fetchAuthorizedPinHash();
    return !!h;
  }

  async function setupPin(newPin) {
    const cleanNew = (newPin || "").toString().trim();
    if (!/^\d{4}$/.test(cleanNew)) {
      throw new Error("PIN must be exactly 4 numeric digits.");
    }
    const newHash = await hashPin(cleanNew);
    localStorage.setItem(PhysioConfig.STORAGE_KEYS.PIN_HASH, newHash);
    localStorage.removeItem(PhysioConfig.STORAGE_KEYS.SECURE_PIN);
    await savePinHashToCloud(newHash);
    const fbUser = getCurrentFirebaseUser();
    return setSession(fbUser ? fbUser.uid : "anjali", PhysioConfig.CLINIC_NAME || "Dr. Anjali Vishwakarma", "Doctor");
  }

  async function login(pin) {
    const cleanPin = (pin || "").toString().trim();
    if (!/^\d{4}$/.test(cleanPin)) {
      throw new Error("PIN must be exactly 4 digits.");
    }

    const authorizedHash = await fetchAuthorizedPinHash();
    if (!authorizedHash) {
      // First-time setup when no PIN exists anywhere yet
      return await setupPin(cleanPin);
    }

    const candidateHash = await hashPin(cleanPin);
    if (candidateHash === authorizedHash) {
      const fbUser = getCurrentFirebaseUser();
      return setSession(fbUser ? fbUser.uid : "anjali", PhysioConfig.CLINIC_NAME || "Dr. Anjali Vishwakarma", "Doctor");
    } else {
      throw new Error("Incorrect PIN. Access denied.");
    }
  }

  async function changePin(oldPin, newPin) {
    const cleanOld = (oldPin || "").toString().trim();
    const cleanNew = (newPin || "").toString().trim();

    const currentHash = await fetchAuthorizedPinHash();
    if (currentHash) {
      const oldHash = await hashPin(cleanOld);
      if (oldHash !== currentHash) {
        throw new Error("Current PIN is incorrect.");
      }
    }

    if (!/^\d{4}$/.test(cleanNew)) {
      throw new Error("New PIN must be exactly 4 numeric digits.");
    }

    const newHash = await hashPin(cleanNew);
    localStorage.setItem(PhysioConfig.STORAGE_KEYS.PIN_HASH, newHash);
    localStorage.removeItem(PhysioConfig.STORAGE_KEYS.SECURE_PIN);
    await savePinHashToCloud(newHash);
    return true;
  }

  function setSession(username, name, role) {
    currentUser = username;
    currentName = name;
    currentRole = role;

    localStorage.setItem(PhysioConfig.STORAGE_KEYS.CURRENT_USER, username);
    localStorage.setItem(PhysioConfig.STORAGE_KEYS.CURRENT_NAME, name);
    localStorage.setItem(PhysioConfig.STORAGE_KEYS.CURRENT_ROLE, role);
    localStorage.setItem(PhysioConfig.STORAGE_KEYS.LOGIN_TIME, Date.now().toString());

    return { username, name, role };
  }

  function lockScreen() {
    currentUser = null;
    localStorage.removeItem(PhysioConfig.STORAGE_KEYS.CURRENT_USER);
    localStorage.removeItem(PhysioConfig.STORAGE_KEYS.LOGIN_TIME);
    window.location.reload();
  }

  async function logout() {
    currentUser = null;
    currentName = null;
    currentRole = "Doctor";

    localStorage.removeItem(PhysioConfig.STORAGE_KEYS.CURRENT_USER);
    localStorage.removeItem(PhysioConfig.STORAGE_KEYS.CURRENT_NAME);
    localStorage.removeItem(PhysioConfig.STORAGE_KEYS.CURRENT_ROLE);
    localStorage.removeItem(PhysioConfig.STORAGE_KEYS.LOGIN_TIME);

    try {
      if (ensureFirebase() && typeof firebase.auth === 'function') {
        await firebase.auth().signOut();
      }
    } catch (e) {
      console.warn("Firebase signOut notice:", e);
    }

    window.location.reload();
  }

  function getSession() {
    return {
      username: currentUser,
      name: currentName || "Dr. Anjali Vishwakarma",
      role: currentRole || "Doctor"
    };
  }

  return {
    init,
    checkSession,
    waitForAuthReady,
    getCurrentFirebaseUser,
    isCloudAuthenticated,
    getIdToken,
    getAuthHeaders,
    signInWithEmail,
    hashPin,
    hasConfiguredPin,
    setupPin,
    login,
    changePin,
    lockScreen,
    logout,
    getSession
  };
})();
