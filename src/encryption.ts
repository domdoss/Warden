/**
 * AES-256-GCM encryption for user API keys.
 * Master key stored in data/env/env as WARDEN_ENCRYPTION_KEY.
 * Auto-generated on first use.
 */
import crypto from 'crypto';
import { readEnvFile, writeEnvVars } from './env.js';
import { logger } from './logger.js';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;

let cachedMasterKey: Buffer | null = null;

export function getOrCreateMasterKey(): Buffer {
  if (cachedMasterKey) return cachedMasterKey;

  const env = readEnvFile(['WARDEN_ENCRYPTION_KEY']);
  if (env.WARDEN_ENCRYPTION_KEY) {
    cachedMasterKey = Buffer.from(env.WARDEN_ENCRYPTION_KEY, 'hex');
    return cachedMasterKey;
  }

  // Generate and persist a new master key
  const key = crypto.randomBytes(32);
  writeEnvVars({ WARDEN_ENCRYPTION_KEY: key.toString('hex') });
  logger.info('Generated new WARDEN_ENCRYPTION_KEY');
  cachedMasterKey = key;
  return key;
}

export function encryptApiKey(plaintext: string): {
  encrypted: string;
  iv: string;
  authTag: string;
} {
  const key = getOrCreateMasterKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return { encrypted, iv: iv.toString('hex'), authTag };
}

export function decryptApiKey(
  encrypted: string,
  iv: string,
  authTag: string,
): string {
  const key = getOrCreateMasterKey();
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    key,
    Buffer.from(iv, 'hex'),
  );
  decipher.setAuthTag(Buffer.from(authTag, 'hex'));
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}


