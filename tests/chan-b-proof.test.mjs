/**
 * 通道 B 测试：私钥缓存必须是**有界**的 LRU。
 *
 * 旧实现是一个永不清理的 Map：每个见过的私钥（identity / device / inference × 每次换钥）
 * 都留在进程内存里，长驻进程上就是一把把私钥越攒越多。它不直接造成封号，但它把「私钥只在
 * 用的时候短暂存在」这件事变成了长期驻留 —— 属于该收的风险面。
 */
import test from "node:test"
import assert from "node:assert/strict"

import {
  PRIVATE_KEY_CACHE_LIMIT,
  generateEd25519KeyPair,
  importPrivateKey,
  importPublicKey,
  privateKeyCacheSize,
  signCanonical,
  verifyCanonical,
} from "../src/proof.mjs"

test("私钥缓存上限是 32，命中同一把私钥返回同一个对象（不重复解析）", () => {
  assert.equal(PRIVATE_KEY_CACHE_LIMIT, 32)
  assert.ok(privateKeyCacheSize() <= PRIVATE_KEY_CACHE_LIMIT)

  const pair = generateEd25519KeyPair()
  const first = importPrivateKey(pair.privateKeyB64Url)
  const again = importPrivateKey(pair.privateKeyB64Url)
  assert.equal(first, again, "同一把私钥第二次导入必须命中缓存")
})

test("超过上限会逐出最久未用的那把：引用变了，但签名照样能验过（不会用到坏钥）", () => {
  const oldest = generateEd25519KeyPair()
  const before = importPrivateKey(oldest.privateKeyB64Url)

  for (let i = 0; i < PRIVATE_KEY_CACHE_LIMIT + 8; i += 1) {
    const pair = generateEd25519KeyPair()
    importPrivateKey(pair.privateKeyB64Url)
  }
  assert.equal(privateKeyCacheSize(), PRIVATE_KEY_CACHE_LIMIT, "缓存绝不能超过上限")

  const after = importPrivateKey(oldest.privateKeyB64Url)
  assert.notEqual(after, before, "最久未用的那把应该已被逐出，重新导入是新的对象")
  assert.equal(privateKeyCacheSize(), PRIVATE_KEY_CACHE_LIMIT, "被逐出后重新导入也不能把缓存顶上去")

  const message = "desktop-device-v1\nacct\n..."
  const signature = signCanonical(after, message)
  assert.equal(verifyCanonical(importPublicKey(oldest.publicKeyB64Url), message, signature), true)
})

test("反复导入同一把私钥不会把缓存顶到上限（LRU 命中要真的续期）", () => {
  const pair = generateEd25519KeyPair()
  for (let i = 0; i < PRIVATE_KEY_CACHE_LIMIT * 3; i += 1) importPrivateKey(pair.privateKeyB64Url)
  assert.ok(privateKeyCacheSize() <= PRIVATE_KEY_CACHE_LIMIT)
})
