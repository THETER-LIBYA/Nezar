import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

function resolveEncryptionKey(): Buffer | null {
  const raw = process.env.ENCRYPTION_KEY?.trim();
  if (!raw) return null;

  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  const base64Buf = Buffer.from(raw, 'base64');
  if (base64Buf.length === 32) {
    return base64Buf;
  }
  // Derive deterministic 256-bit key from user passphrase via SHA-256
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

export function isEncryptionConfigured(): boolean {
  return resolveEncryptionKey() !== null;
}

export function encryptSecret(plaintext: string): string {
  const key = resolveEncryptionKey();
  if (!key) {
    throw new Error('ENCRYPTION_KEY environment variable is not configured.');
  }
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string): string {
  const key = resolveEncryptionKey();
  if (!key) {
    throw new Error('ENCRYPTION_KEY environment variable is not configured.');
  }
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted secret format.');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(dataB64, 'base64');

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export function redactSecrets(input: unknown): unknown {
  if (typeof input === 'string') {
    return input
      .replace(/(signature=)([a-fA-F0-9]{16,})/gi, '$1[REDACTED]')
      .replace(/(X-MBX-APIKEY["']?\s*[:=]\s*["']?)([A-Za-z0-9]{10,})/gi, '$1[REDACTED]');
  }
  if (Array.isArray(input)) {
    return input.map(redactSecrets);
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      if (/secret|password|apikey|api_key|private|signature|token|encryption/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return input;
}
