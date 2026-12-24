/**
 * Who is signed in, and the small account helpers every page uses.
 *
 * Was src/lib/firebase.ts. Nothing here has used Firebase since Stage 5 of
 * removing Firebase (STAGE5_STAFF_SIGNIN.md); Stage 7 gave it its real name.
 *
 * Everyone signs in with Supabase:
 *   - customers with phone + WhatsApp code (otpAuth.ts);
 *   - staff and the HoReCa account with email + password, or with a WhatsApp
 *     code when their phone belongs to exactly one staff account
 *     (otpAuth.signInStaffWithPassword, and the server rule in firebaseAuth.ts).
 *
 * The session listener that fills `useAuth` lives in otpAuth.ts.
 *
 * What was removed with Firebase, on purpose:
 *   - the Firestore `users` document as the source of a staff member's role;
 *     roles come from web_users only;
 *   - the rule that made any email starting `admin@` (or one of a list of
 *     addresses) an admin automatically, client-side;
 *   - Google sign-in and self-service email sign-up.
 */

import { create } from 'zustand';
import { releaseAuth } from './authSession';
import { supabase } from './supabase';
import { THIS_DEVICE_ONLY } from './sessionSync';
// customerProfile.ts and account.ts import only TYPES back from this file,
// which TypeScript erases, so neither is a runtime cycle.
import { saveProfileFields, saveAddresses } from './customerProfile';
import { saveOwnProfile } from './account';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

/**
 * Kept with its old name and behaviour (log, then throw) for the pages that
 * still call it from their catch blocks. It no longer has a Firebase user to
 * describe.
 */
export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const message = error instanceof Error ? error.message : String(error);
  const isQuota = /quota|limit exceeded/i.test(message);
  if (!isQuota) console.error('[DATA] request failed:', JSON.stringify({ error: message, operationType, path }));
  throw new Error(JSON.stringify({ error: message, operationType, path, isQuota }));
}

export function isQuotaError(error: any): boolean {
  try {
    return JSON.parse(error.message).isQuota === true;
  } catch {
    return String(error).toLowerCase().includes('quota');
  }
}

// Address interface for multiple addresses
export interface Address {
  id: string;
  label: string;
  name?: string;
  phone?: string;
  line1: string;
  line2: string;
  landmark?: string;
  city: string;
  state: string;
  pincode: string;
  isDefault?: boolean;
}

// User Record in DB
export interface AppUser {
  uid: string;
  email: string;
  displayName: string;
  role: 'admin' | 'customer' | 'horeca' | 'horeca_admin' | 'sales';
  phone?: string;
  address?: string; // legacy address
  addresses?: Address[];
  points?: number;
  createdAt: number;
}

interface AuthState {
  user: AppUser | null;
  loading: boolean;
  setUser: (user: AppUser | null) => void;
  setLoading: (loading: boolean) => void;
}

const getInitialAuthUser = (): AppUser | null => {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem('cached_auth_user');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const initialCachedUser = getInitialAuthUser();

export const useAuth = create<AuthState>((set) => ({
  user: initialCachedUser,
  loading: !initialCachedUser,
  setUser: (user) => {
    if (typeof window !== 'undefined') {
      if (user) {
        try {
          localStorage.setItem('cached_auth_user', JSON.stringify(user));
        } catch {
          // ignore
        }
      } else {
        localStorage.removeItem('cached_auth_user');
      }
    }
    set({ user });
  },
  setLoading: (loading) => set({ loading }),
}));

/** Sign out of Supabase in this browser, and clear the cached user. Other devices stay signed in. */
export const signOut = async () => {
  try {
    if (supabase) await supabase.auth.signOut(THIS_DEVICE_ONLY);
  } catch (err) {
    console.error('Sign-out error', err);
  }
  releaseAuth('supabase');
  useAuth.getState().setUser(null);
};

/**
 * Staff passwords are set from one-time links an admin generates
 * (scripts/staffSetPasswordLinks.ts); there is no self-service reset email.
 */
export const sendPasswordReset = async (_email: string) => {
  throw new Error('Ask an admin for a new set-password link.');
};

/**
 * Save the signed-in person's own profile change. Customers write their rows
 * directly under row rules (customerProfile.ts); staff and the HoReCa account
 * go through the server (account.ts), because those rules would match no row
 * for them and report it as success.
 */
async function persistOwn(
  user: AppUser,
  change: { fields?: { display_name?: string; legacy_address?: string }; addresses?: Address[] }
): Promise<void> {
  if (user.role === 'customer') {
    if (change.fields && Object.keys(change.fields).length) await saveProfileFields(user.uid, change.fields);
    if (change.addresses) await saveAddresses(user.uid, change.addresses);
    return;
  }
  await saveOwnProfile(change);
}

export const deleteUserAddress = async (addressId: string) => {
  const currentUser = useAuth.getState().user;
  if (!currentUser) return;

  const currentAddresses = currentUser.addresses || [];
  let updatedAddresses = currentAddresses.filter(a => a.id !== addressId);

  // If deleted address was default and there are remaining addresses, set the first as default
  const deletedAddress = currentAddresses.find(a => a.id === addressId);
  if (deletedAddress?.isDefault && updatedAddresses.length > 0) {
    if (!updatedAddresses.some(a => a.isDefault)) {
      updatedAddresses = updatedAddresses.map((a, idx) => ({ ...a, isDefault: idx === 0 }));
    }
  }

  useAuth.getState().setUser({ ...currentUser, addresses: updatedAddresses });

  try {
    await persistOwn(currentUser, { addresses: updatedAddresses });
  } catch (err) {
    console.warn("Could not delete address:", err);
  }
};

export const setDefaultUserAddress = async (addressId: string) => {
  const currentUser = useAuth.getState().user;
  if (!currentUser || !currentUser.addresses) return;

  const updatedAddresses = currentUser.addresses.map(a => ({ ...a, isDefault: a.id === addressId }));
  useAuth.getState().setUser({ ...currentUser, addresses: updatedAddresses });

  try {
    await persistOwn(currentUser, { addresses: updatedAddresses });
  } catch (err) {
    console.warn("Could not set default address:", err);
  }
};

export const deleteUserLegacyAddress = async () => {
  const currentUser = useAuth.getState().user;
  if (!currentUser) return;

  const { address: _gone, ...rest } = currentUser;
  useAuth.getState().setUser({ ...rest, address: undefined });

  try {
    await persistOwn(currentUser, { fields: { legacy_address: '' } });
  } catch (err) {
    console.warn("Could not delete legacy address:", err);
  }
};

export const updateUserDisplayName = async (newName: string): Promise<AppUser> => {
  const currentUser = useAuth.getState().user;
  if (!currentUser) throw new Error("No authenticated user");

  const trimmed = newName.trim();
  if (!trimmed) throw new Error("Name cannot be empty");

  const updatedUser: AppUser = { ...currentUser, displayName: trimmed };
  useAuth.getState().setUser(updatedUser);

  try {
    await persistOwn(currentUser, { fields: { display_name: trimmed } });
  } catch (err) {
    console.warn("Could not save updated displayName:", err);
  }

  return updatedUser;
};
