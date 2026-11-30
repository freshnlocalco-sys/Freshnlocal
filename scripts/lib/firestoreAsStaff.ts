/**
 * Read a whole Firestore collection as a signed-in staff member, for the two
 * pre-release checks (reconcileOrders.ts, syncHorecaPricesFromFirestore.ts).
 *
 * WHY NOT A TOKEN AND THE REST API
 * --------------------------------
 * Both scripts used to call Firestore's REST API with a staff ID token. On
 * 30 Nov 2026 that API refused every request for this database -- even an
 * anonymous read of the public `products` collection -- while the Firebase
 * client library, which the catalogue drift report uses, read the same data
 * fine. So these read through the library too. The library cannot adopt an ID
 * token, so it signs in with the staff member's email and password.
 *
 * The password is asked for in the terminal with nothing echoed, and is never
 * stored, logged or passed on the command line. FIREBASE_STAFF_EMAIL can preset
 * the email.
 *
 * Values come back in the same shape the REST path gave (timestamps as ISO
 * strings, like orderMirror.ts's docToObject), so the comparisons downstream
 * are unchanged.
 */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import { collection, getDocs, initializeFirestore, Timestamp } from 'firebase/firestore';

const ask = (question: string): Promise<string> =>
  new Promise(resolve => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, answer => { rl.close(); resolve(answer.trim()); });
  });

/** Reads a line from the terminal without showing what is typed. */
const askHidden = (question: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) { reject(new Error('Run this in a terminal: it asks for a password.')); return; }
    process.stdout.write(question);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (c === '\u0003') { stdin.setRawMode(false); process.stdout.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') { value = value.slice(0, -1); continue; }
        value += c;
      }
    };
    stdin.on('data', onData);
  });

/** Firestore values to plain JSON, timestamps as ISO strings. */
const plain = (v: unknown): any => {
  if (v instanceof Timestamp) return v.toDate().toISOString();
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = plain(x);
    return out;
  }
  return v;
};

export async function readCollectionAsStaff(name: string): Promise<Array<{ id: string } & Record<string, any>>> {
  const config = JSON.parse(readFileSync('./firebase-applet-config.json', 'utf8'));
  const app = initializeApp(config);
  const auth = getAuth(app);
  const email = (process.env.FIREBASE_STAFF_EMAIL || '').trim() || await ask('Staff email: ');
  const password = await askHidden('Password (not shown): ').catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    const code = (err as { code?: string }).code || 'unknown';
    console.error(`Sign-in refused (${code}). Use the email and password you sign in to the live dashboard with.`);
    process.exit(1);
  }
  const db = initializeFirestore(app, { experimentalForceLongPolling: true },
    config.firestoreDatabaseId || 'ai-studio-6ec7829e-2bd5-4dd4-9c99-1e64c572ed67');
  try {
    const snap = await getDocs(collection(db, name));
    return snap.docs.map(d => ({ id: d.id, ...plain(d.data()) }));
  } catch (err) {
    const code = (err as { code?: string }).code || 'unknown';
    console.error(`Firestore refused to list ${name} (${code}). The account may not be staff on the live site.`);
    process.exit(1);
  } finally {
    await signOut(auth).catch(() => {});
  }
}
