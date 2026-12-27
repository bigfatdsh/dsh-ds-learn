import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { crc32, deflateRawSync } from 'node:zlib'
import { extractDocxText } from '../src/host/import-source-repair.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeZip(entries, method) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, 'utf8')
    const raw = Buffer.from(content, 'utf8')
    const compressed = method === 8 ? deflateRawSync(raw) : raw
    const crc = crc32(raw) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    localParts.push(local, nameBytes, compressed)
    centralParts.push(central, nameBytes)
    offset += local.length + nameBytes.length + compressed.length
  }
  const central = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, central, eocd])
}

test('self-contained DOCX extraction supports stored and deflated ZIPs, paragraphs, tab/br and entities', () => {
  const xml = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + '<w:p><w:r><w:t>第一段 &amp; &lt;tag&gt; &#x4E2D;&#25991;</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:br/><w:t>C</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t>&quot;Q&quot; &apos;A&apos;</w:t></w:r></w:p>'
    + '</w:body></w:document>'
  const expected = '第一段 & <tag> 中文\nA\tB\nC\n"Q" \'A\'\n'
  for (const method of [0, 8]) {
    const zip = makeZip([['[Content_Types].xml', '<Types/>'], ['word/document.xml', xml]], method)
    assert.equal(extractDocxText(zip), expected)
  }
})

test('built index.js bundle extracts real DOCX and PDF fixtures without dynamic require failures', () => {
  const build = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: root, encoding: 'utf8' })
  assert.equal(build.status, 0, build.stderr || build.stdout)
  const docx = path.join(root, 'test', 'fixtures', 'sample.docx')
  const pdf = path.join(root, 'test', 'fixtures', 'sample.pdf')
  const childScript = [
    "const mod = await import('./index.js')",
    "const results = {}",
    `for (const file of ${JSON.stringify([docx, pdf])}) {`,
    "  results[file] = await mod.extractImportSourceText(file)",
    "}",
    "console.log(JSON.stringify(results))",
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], { cwd: root, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr || child.stdout)
  assert.doesNotMatch(child.stderr, /Dynamic require/i)
  const results = JSON.parse(child.stdout.trim().split('\n').at(-1))
  assert.ok(results[docx] && results[docx].includes('代数'))
  assert.ok(results[docx].includes('答案：C'))
  assert.ok(results[pdf] && results[pdf].includes('2 + 3'))
})
