import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const ok = []
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
function must(condition, message) { if (condition) ok.push(message); else failures.push(message) }

must(pkg.name === 'dsh-ds-learn', 'package name is dsh-ds-learn')
must(pkg.type === 'module', 'package is ESM')
for (const [name, target] of Object.entries(pkg.exports ?? {})) {
  const rel = typeof target === 'string' ? target : target?.default
  must(rel && fs.existsSync(path.join(root, rel)), `export ${name} -> ${rel ?? '(missing)'}`)
}
for (const listed of pkg.files ?? []) {
  if (listed.includes('*')) continue
  must(fs.existsSync(path.join(root, listed)), `packaged file/dir exists: ${listed}`)
}
must(fs.existsSync(path.join(root, 'cordis.patch.yml')), 'cordis.patch.yml exists')
must(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch points to cordis.patch.yml')
must(pkg.dsh?.client?.platform === 'web', 'client platform is web')
must(pkg.dsh?.client?.immediately === true, 'client loads immediately')
must(pkg.exports?.['./client'] === './client.js', 'client export points to client.js')
must(pkg.exports?.['./tools'] === undefined || fs.existsSync(path.join(root, pkg.exports['./tools'])), 'optional tools export target exists')

const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
must(patch.includes('id: ds-learn') && patch.includes("name: 'dsh-ds-learn'"), 'patch inserts host plugin ds-learn')
must(patch.includes('id: preset-ds-learn-tutor'), 'patch inserts dedicated preset')
must(patch.includes("name: '@deepseek-ai/dsh-agent-preset'"), 'patch uses agent-preset plugin')
must(patch.includes("name: 'dsh-ds-learn/tools'"), 'preset references scoped learn tools')
for (const tool of ['tool-bash', 'tool-fs', 'tool-web', 'tool-document', 'tool-todo', 'tool-subagent', 'tool-workflow', 'plan-mode', 'tool-skill']) {
  must(patch.includes(`id: ${tool}`), `preset retains standard tool: ${tool}`)
}

for (const f of ['index.js', 'tools.js', 'client.js']) {
  const p = path.join(root, f)
  if (!fs.existsSync(p)) { failures.push(`${f} exists`); continue }
  const res = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' })
  must(res.status === 0, `${f} parses (node --check)${res.status !== 0 ? ': ' + (res.stderr || '').trim().slice(0, 300) : ''}`)
}
if (fs.existsSync(path.join(root, 'client.js'))) {
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  must(client.includes('window.__ModuleLoader__.load') && client.includes("id: 'dsh-ds-learn'"), 'client uses DSH module loader with matching id')
  must(!/require\(["']react-dom/.test(client), 'client does not bundle react-dom')
}
const macOnlyCommands = ['/usr/bin/osascript', '/usr/bin/sips']
for (const file of fs.readdirSync(path.join(root, 'src', 'host')).filter(name => name.endsWith('.ts'))) {
  const source = fs.readFileSync(path.join(root, 'src', 'host', file), 'utf8')
  must(!macOnlyCommands.some(command => source.includes(command)), `host source ${file} does not call macOS-only system commands`)
}
if (fs.existsSync(path.join(root, 'index.js'))) {
  const hostBundle = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  must(hostBundle.includes(`'${pkg.version}'`) || hostBundle.includes(`"${pkg.version}"`), 'host bundle contains package version')
  must(!macOnlyCommands.some(command => hostBundle.includes(command)), 'host bundle does not call macOS-only system commands')
}

const data = { root, ok: ok.length, failures }
console.log(JSON.stringify(data, null, 2))
if (failures.length) process.exit(1)
