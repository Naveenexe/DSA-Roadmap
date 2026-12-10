// Helper utilities for System Design index & localStorage persistence (SRS 4.1)

let indexCachePromise = null;

export function getSdUserKey(user) {
  return user?.username ? user.username.toLowerCase() : 'guest';
}

export function getSdReadStorageKey(user) {
  return `chainline_sd_read_${getSdUserKey(user)}`;
}

export function getSdNotesStorageKey(user) {
  return `chainline_sd_notes_${getSdUserKey(user)}`;
}

export function loadSdReadSet(user) {
  try {
    const raw = localStorage.getItem(getSdReadStorageKey(user));
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch (_) {
    return new Set();
  }
}

export function saveSdReadSet(user, readSet) {
  try {
    localStorage.setItem(getSdReadStorageKey(user), JSON.stringify(Array.from(readSet)));
  } catch (err) {
    console.error('Failed to save System Design read state:', err);
  }
}

export function loadSdNotesMap(user) {
  try {
    const raw = localStorage.getItem(getSdNotesStorageKey(user));
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

export function saveSdModuleNote(user, slug, content) {
  if (!slug) return;
  try {
    const key = getSdNotesStorageKey(user);
    const map = loadSdNotesMap(user);
    if (content && content.length > 0) {
      map[slug] = content;
    } else {
      delete map[slug];
    }
    localStorage.setItem(key, JSON.stringify(map));
  } catch (err) {
    console.error('Failed to save System Design module note:', err);
  }
}

export async function fetchSystemDesignIndex() {
  if (!indexCachePromise) {
    indexCachePromise = fetch('/data/system-design/index.json')
      .then((res) => {
        if (!res.ok) {
          throw new Error(`Failed to load System Design index (${res.status})`);
        }
        return res.json();
      })
      .catch((err) => {
        indexCachePromise = null;
        throw err;
      });
  }
  return indexCachePromise;
}
