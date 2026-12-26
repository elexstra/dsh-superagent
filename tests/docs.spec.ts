import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { builtInParts, defaultPrompts, promptParts } from '../src/app/prompts.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const publicDocs = ['docs/USER-GUIDE.md', 'docs/UPSTREAM.md', 'docs/ARCHITECTURE.md', 'docs/PROMPTS.md']
const documents = ['README.md', 'AGENTS.md', 'src/README.md', 'src/CHANGELOG.md', ...publicDocs]
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
const manifest = JSON.parse(read('package.json')) as { files: string[]; scripts: Record<string, string>; dependencies: Record<string, string>; devDependencies: Record<string, string>; peerDependencies: Record<string, string> }
const sourceFiles = (directory: string): string[] => readdirSync(join(ROOT, directory), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && /\.tsx?$/.test(entry.name)).map(entry => join(entry.parentPath, entry.name))
function localLinks(file: string): string[] {
  return [...read(file).matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]!.split('#')[0]!).filter(target => target && !/^[a-z]+:/.test(target))
}
/**
 * docs/PROMPTS.md 组合顺序句里的段名与 `promptParts` 产出的 part 的对应关系。它只说明文档怎么称呼代码里的
 * part，不规定顺序：期望顺序由 `promptParts` 的实际返回值决定，文档是被校验对象。
 */
const SEGMENT_OF_PART: Record<string, string> = {
  'runtime/shared': '共享约定',
  'runtime/orchestrator': '当前角色',
  'runtime/worker': '当前角色',
  communication: '三项团队约定',
  scope: '三项团队约定',
  delivery: '三项团队约定',
  'runtime/subscriptions': '订阅协议',
  'runtime/replies': '回复协议（仅 Router）',
  'runtime/voice': '交流层（voice，仅 Router）',
  'runtime/dispatch': '本角色的派工或执行协议',
  'runtime/work': '本角色的派工或执行协议',
  'runtime/admission': 'Router 的主动评估协议',
  'runtime/handoff': '交接协议',
  'runtime/environment': '当前执行环境',
  'runtime/workspaces': 'Router 的工作目录（workspaces，仅 Router）',
  'runtime/policy': 'Router 当前策略',
}

describe('public documentation and distribution', () => {
  it('resolves links in current project documentation without reference documents', () => {
    const missing = documents.flatMap(file => localLinks(file).filter(target => !existsSync(resolve(ROOT, dirname(file), target))).map(target => `${file} → ${target}`))
    expect(missing).toEqual([])
  })
  it('contains no unresolved merge markers in public documentation', () => {
    expect(documents.filter(file => /^(<{7}|>{7}) /m.test(read(file)))).toEqual([])
  })
  it('packages only the maintained public documents', () => {
    expect(manifest.files.filter(file => file.startsWith('docs/')).sort()).toEqual([...publicDocs].sort())
    expect(manifest.files).not.toContain('docs')
  })
  it('builds before packing and includes all runtime asset families', () => {
    expect(manifest.scripts.prepack).toBe('pnpm build')
    for (const family of ['lib', 'cordis.patch.yml', 'prompts', 'skills', 'locale/*.json', 'LICENSE']) expect(manifest.files).toContain(family)
  })
  it('uses declared registry dependencies without machine-local package links', () => {
    const invalid = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies }).filter(([, version]) => /^(?:file:|link:|workspace:|\/|\.\.?\/)/.test(version))
    expect(invalid).toEqual([])
  })
  it('resolves source-relative imports entirely within the checked-out project', () => {
    const missing = [...sourceFiles('src'), ...sourceFiles('tests')].flatMap(file => {
      const source = readFileSync(file, 'utf8')
      return [...source.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)].flatMap(match => {
        const target = resolve(dirname(file), match[1]!.split('?')[0]!)
        // `resolve()` yields backslashes on Windows, so containment is a relative path that neither starts at the parent
        // directory nor names another absolute path.
        const inside = relative(ROOT, target)
        return inside && !inside.startsWith('..') && !isAbsolute(inside) && existsSync(target) ? [] : [`${file}: ${match[1]}`]
      })
    })
    expect(missing).toEqual([])
  })
  // 内置段落表：`## 内置段落` 下的表格要覆盖 builtInParts() 的每个 key（以反引号键名出现）。
  // runtime/workspaces 由宿主生成，不在 builtInParts() 里，它的位置由下一条测试校验。
  it('lists every built-in prompt part in the PROMPTS.md table', () => {
    const doc = read('docs/PROMPTS.md')
    const start = doc.indexOf('## 内置段落')
    expect(start).toBeGreaterThanOrEqual(0)
    const end = doc.indexOf('\n## ', start + 1)
    const table = doc.slice(start, end < 0 ? undefined : end)
    const missing = Object.keys(builtInParts()).filter(part => !table.includes(`\`${part}\``))
    expect(missing).toEqual([])
  })
  // 组合顺序：从文档那句解析段名，再按 promptParts 的实际段序找每段的下标；下标必须沿代码顺序不递减。
  it('keeps the documented prompt composition order in step with promptParts', () => {
    const sentence = read('docs/PROMPTS.md').match(/每次模型请求会组合：([^。]+)。/)
    expect(sentence).not.toBeNull()
    const segments = sentence![1]!.split(' → ').map(segment => segment.trim())
    const policy = { key: 'runtime/policy', text: 'p' }, workspaces = { key: 'runtime/workspaces', text: 'w' }
    for (const role of ['orchestrator', 'worker'] as const) {
      const indexes = promptParts(defaultPrompts(), role, 'env', policy, workspaces).map(part => {
        const segment = SEGMENT_OF_PART[part.name]
        expect(segment, `${role} part ${part.name} has a documented segment`).toBeDefined()
        const index = segments.indexOf(segment!)
        expect(index, `${role} part ${part.name} → ${segment}`).toBeGreaterThanOrEqual(0)
        return index
      })
      expect(indexes, `${role} composition order`).toEqual([...indexes].sort((left, right) => left - right))
    }
  })
})
