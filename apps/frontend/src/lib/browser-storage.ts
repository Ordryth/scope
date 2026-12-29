// Browser privacy settings can deny even reading the Storage property.
function optionalStorage(area: 'localStorage' | 'sessionStorage') {
  return {
    getItem(key: string) {
      try { return window[area].getItem(key); } catch { return null; }
    },
    setItem(key: string, value: string) {
      try { window[area].setItem(key, value); } catch { /* Storage is optional. */ }
    },
    removeItem(key: string) {
      try { window[area].removeItem(key); } catch { /* Storage is optional. */ }
    },
  };
}

export const preferences = optionalStorage('localStorage');
export const tabStorage = optionalStorage('sessionStorage');
