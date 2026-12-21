// Access tokens are encrypted at rest with AES-256-GCM.
// Key: ENCRYPTION_KEY (64 hex chars) if set, otherwise a random key generated once
// into DATA_DIR/encryption.key (mode 0600). Back that file up with the database:
// without it the stored bank connections cannot be decrypted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';

function loadKey(): Buffer {
  if (config.encryptionKey) {
    const k = Buffer.from(config.encryptionKey, 'hex');
    if (k.length !== 32) throw new Error('ENCRYPTION_KEY must be 64 hex characters (32 bytes)');
    return k;
  }
  const file = path.join(config.dataDir, 'encryption.key');
  if (fs.existsSync(file)) return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  const k = crypto.randomBytes(32);
  fs.writeFileSync(file, k.toString('hex'), { mode: 0o600 });
  return k;
}

let key: Buffer | null = null;
const getKey = () => (key ??= loadKey());

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join(':');
}

export function decrypt(blob: string): string {
  const [v, iv, tag, data] = blob.split(':');
  if (v !== 'v1') throw new Error('unknown token format');
  const d = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}
