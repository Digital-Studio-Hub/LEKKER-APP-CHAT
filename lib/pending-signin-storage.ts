import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  clearPendingSignIn,
  loadPendingSignIn,
  savePendingSignIn,
  type PendingSignIn,
  type PendingSignInStore,
} from "@/lib/pending-signin";

const store: PendingSignInStore = {
  getItem: (key) => AsyncStorage.getItem(key),
  setItem: (key, value) => AsyncStorage.setItem(key, value),
  removeItem: (key) => AsyncStorage.removeItem(key),
};

export function loadStoredPendingSignIn(now?: number): Promise<PendingSignIn | null> {
  return loadPendingSignIn(store, now);
}

export function saveStoredPendingSignIn(record: PendingSignIn): Promise<void> {
  return savePendingSignIn(store, record);
}

export function clearStoredPendingSignIn(): Promise<void> {
  return clearPendingSignIn(store);
}
