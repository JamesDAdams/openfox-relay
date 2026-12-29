import { describe, expect, it } from 'vitest'
import { decrypt, encrypt, fingerprint, generateKeyPair, messageAad, openLocal, sealLocal } from './crypto.js'

describe('crypto', () => {
  it('round-trips a message between two identities', async () => {
    const plugin = await generateKeyPair()
    const device = await generateKeyPair()
    const aad = messageAad('install-1', 'p2d', 'msg-1')
    const envelope = await encrypt(device.publicKey, 'question secrète', aad)
    const plain = await decrypt(device, envelope, aad)
    expect(plain).toBe('question secrète')
    expect(envelope.ct).not.toContain('question')
    expect(plugin.publicKey).not.toBe(device.publicKey)
  })

  it('rejects a mismatched AAD (installation/direction/message id)', async () => {
    const device = await generateKeyPair()
    const envelope = await encrypt(device.publicKey, 'secret', messageAad('install-1', 'p2d', 'm1'))
    await expect(decrypt(device, envelope, messageAad('install-1', 'p2d', 'm2'))).rejects.toThrow()
    await expect(decrypt(device, envelope, messageAad('install-2', 'p2d', 'm1'))).rejects.toThrow()
  })

  it('rejects decryption with the wrong identity', async () => {
    const device = await generateKeyPair()
    const other = await generateKeyPair()
    const aad = messageAad('install-1', 'd2p', 'm1')
    const envelope = await encrypt(device.publicKey, 'secret', aad)
    await expect(decrypt(other, envelope, aad)).rejects.toThrow()
  })

  it('produces a stable readable fingerprint', async () => {
    const device = await generateKeyPair()
    const first = await fingerprint(device.publicKey)
    expect(first).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/)
    expect(await fingerprint(device.publicKey)).toBe(first)
  })

  it('seals local storage blobs with the device private key', async () => {
    const device = await generateKeyPair()
    const sealed = await sealLocal(device, '{"cache":true}')
    expect(sealed.ct).not.toContain('cache')
    expect(await openLocal(device, sealed)).toBe('{"cache":true}')
    const other = await generateKeyPair()
    await expect(openLocal(other, sealed)).rejects.toThrow()
  })
})
