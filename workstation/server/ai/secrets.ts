import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Keys people add are sealed with AES-256-GCM under `AI_KEYS_SECRET`, with the record's id bound in
 * as associated data, so a sealed key copied onto another record does not open. Without the secret,
 * nothing can be sealed or opened and adding keys is off.
 */
export type Sealer = {
  seal(id: string, plain: string): string;
  open(id: string, sealed: string): string;
};

export function sealer(secret: string | undefined): Sealer | null {
  const raw = secret?.trim();
  if (!raw || raw.length < 32) return null;
  // Any long random string works; it is stretched to exactly 32 bytes.
  const key = createHash('sha256').update(`sandbox ai keys\0${raw}`).digest();
  return {
    seal(id, plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(id));
      const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
    },
    open(id, sealed) {
      const [v, iv, tag, body] = sealed.split('.');
      if (v !== 'v1' || !iv || !tag || body === undefined) throw new Error('Unreadable key.');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      decipher.setAAD(Buffer.from(id));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([
        decipher.update(Buffer.from(body, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
    },
  };
}

/**
 * Takes anything key-shaped out of text from a provider before it is stored, shown or logged. Some
 * providers echo part of a rejected key ("Incorrect API key provided: sk-…abcd").
 */
export function scrub(text: string, ...keys: string[]) {
  let out = text;
  for (const k of keys) if (k && k.length >= 8) out = out.split(k).join('[key]');
  return out
    .replace(/\b(sk|xai|AIza|key)[-_A-Za-z0-9.*]{8,}/g, '[key]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[key]')
    .slice(0, 300);
}
