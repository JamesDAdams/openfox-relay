/**
 * End-to-end crypto primitives shared by the OpenFox plugin (Node) and the PWA
 * (browser). Uses only `globalThis.crypto` (WebCrypto) — no Node imports — so the
 * same module runs in both places.
 *
 * Scheme: X25519 (ephemeral sender key) + HKDF-SHA256 + AES-256-GCM.
 * AAD binds the installation id, the direction and the message id.
 */

import type { Ciphertext } from './protocol.js'

export type Envelope = Ciphertext

export interface Identity {
  publicKey: string
  privateKey: string
}

export interface Sealed {
  iv: string
  ct: string
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** True when WebCrypto is usable (HTTPS or localhost). */
export function subtleAvailable(): boolean {
  return typeof globalThis.crypto?.subtle === 'object' && globalThis.crypto.subtle !== null
}

function wc(): SubtleCrypto {
  const api = globalThis.crypto?.subtle
  if (!api) {
    throw new Error('WebCrypto unavailable: this page must be served over HTTPS (or from localhost)')
  }
  return api
}

function b64u(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ''
  for (const byte of view) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function unb64u(value: string): Uint8Array<ArrayBuffer> {
  const base = value.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base + '='.repeat((4 - (base.length % 4)) % 4))
  const out = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(length)))
}

export function randomToken(bytes = 32): string {
  return b64u(randomBytes(bytes))
}

export async function sha256B64u(text: string): Promise<string> {
  return b64u(await wc().digest('SHA-256', encoder.encode(text)))
}

export async function generateKeyPair(): Promise<Identity> {
  const pair = (await wc().generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair
  const publicKey = b64u(await wc().exportKey('raw', pair.publicKey))
  const privateKey = b64u(await wc().exportKey('pkcs8', pair.privateKey))
  return { publicKey, privateKey }
}

async function sharedSecret(privateKey: string, peerPublicKey: string): Promise<Uint8Array<ArrayBuffer>> {
  const priv = await wc().importKey('pkcs8', unb64u(privateKey), { name: 'X25519' }, false, ['deriveBits'])
  const pub = await wc().importKey('raw', unb64u(peerPublicKey), { name: 'X25519' }, true, [])
  const bits = await wc().deriveBits({ name: 'X25519', public: pub }, priv, 256)
  return new Uint8Array(bits)
}

async function aesKey(ikm: BufferSource, salt: BufferSource, info: string): Promise<CryptoKey> {
  const hkdf = await wc().importKey('raw', ikm, 'HKDF', false, ['deriveKey'])
  return wc().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(info) },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export async function encrypt(recipientPublicKey: string, plaintext: string, aad: string): Promise<Envelope> {
  const ephemeral = await generateKeyPair()
  const secret = await sharedSecret(ephemeral.privateKey, recipientPublicKey)
  const salt = concat(unb64u(ephemeral.publicKey), unb64u(recipientPublicKey))
  const key = await aesKey(secret, salt, aad)
  const iv = randomBytes(12)
  const ct = await wc().encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(plaintext),
  )
  return { epk: ephemeral.publicKey, iv: b64u(iv), ct: b64u(ct) }
}

export async function decrypt(identity: Identity, envelope: Envelope, aad: string): Promise<string> {
  const secret = await sharedSecret(identity.privateKey, envelope.epk)
  const salt = concat(unb64u(envelope.epk), unb64u(identity.publicKey))
  const key = await aesKey(secret, salt, aad)
  const plain = await wc().decrypt(
    { name: 'AES-GCM', iv: unb64u(envelope.iv), additionalData: encoder.encode(aad) },
    key,
    unb64u(envelope.ct),
  )
  return decoder.decode(plain)
}

/** Short human-comparable fingerprint of a public key: `ab12 cd34 ef56 7890`. */
export async function fingerprint(publicKey: string): Promise<string> {
  const digest = unb64u(await sha256B64u(publicKey))
  const hex = [...digest.subarray(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return hex.slice(0, 16).replace(/(.{4})/g, '$1 ').trim()
}

/** Sealed local storage blob (AES-256-GCM keyed from the device private key). */
export async function sealLocal(identity: Identity, plaintext: string): Promise<Sealed> {
  const key = await aesKey(unb64u(identity.privateKey), new Uint8Array(0), `local:${identity.publicKey}`)
  const iv = randomBytes(12)
  const ct = await wc().encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext))
  return { iv: b64u(iv), ct: b64u(ct) }
}

export async function openLocal(identity: Identity, sealed: Sealed): Promise<string> {
  const key = await aesKey(unb64u(identity.privateKey), new Uint8Array(0), `local:${identity.publicKey}`)
  const plain = await wc().decrypt({ name: 'AES-GCM', iv: unb64u(sealed.iv) }, key, unb64u(sealed.ct))
  return decoder.decode(plain)
}

export type Direction = 'p2d' | 'd2p'

export function messageAad(installId: string, direction: Direction, messageId: string): string {
  return `${installId}|${direction}|${messageId}`
}
