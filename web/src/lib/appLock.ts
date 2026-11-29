const APP_PIN_STORAGE_KEY = 'kuractus:app-pin:v1';
const PBKDF2_ITERATIONS = 210_000;

interface AppPinRecord {
  version: 1;
  salt: string;
  hash: string;
}

function readPinRecord(): AppPinRecord | null {
  try {
    const value = window.localStorage.getItem(APP_PIN_STORAGE_KEY);
    if (!value) return null;
    const record = JSON.parse(value) as Partial<AppPinRecord>;
    return record.version === 1 && typeof record.salt === 'string' && typeof record.hash === 'string'
      ? record as AppPinRecord
      : null;
  } catch {
    return null;
  }
}

export function hasAppPin(): boolean {
  return Boolean(readPinRecord());
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return window.btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(window.atob(value), (character) => character.charCodeAt(0));
}

async function derivePinHash(pin: string, salt: Uint8Array): Promise<Uint8Array> {
  if (!window.crypto?.subtle) throw new Error('Secure PIN storage is unavailable in this app session.');
  const pinBytes = new TextEncoder().encode(pin);
  const key = await window.crypto.subtle.importKey('raw', pinBytes.buffer as ArrayBuffer, 'PBKDF2', false, ['deriveBits']);
  const bits = await window.crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt.buffer as ArrayBuffer, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function setAppPin(pin: string): Promise<void> {
  if (!/^\d{4,12}$/.test(pin)) throw new Error('PIN must contain 4 to 12 digits.');
  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivePinHash(pin, salt);
  const record: AppPinRecord = { version: 1, salt: toBase64(salt), hash: toBase64(hash) };
  window.localStorage.setItem(APP_PIN_STORAGE_KEY, JSON.stringify(record));
}

export async function verifyAppPin(pin: string): Promise<boolean> {
  const record = readPinRecord();
  if (!record) return false;
  const actual = await derivePinHash(pin, fromBase64(record.salt));
  const expected = fromBase64(record.hash);
  if (actual.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < actual.length; index += 1) difference |= actual[index] ^ expected[index];
  return difference === 0;
}
