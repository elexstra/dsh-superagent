import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const dir = join(process.cwd(), 'src/client')
const css = readFileSync(join(dir, 'client.css'), 'utf8')
const code = readdirSync(dir).filter(name => /\.tsx?$/.test(name)).map(name => readFileSync(join(dir, name), 'utf8')).join('\n')

it('styles only classes a component uses', () => {
  // Template literals like `dt-btn-${variant}` match any class with that prefix.
  const prefixes = [...code.matchAll(/(dt-[\w-]*-)\$\{/g)].map(match => match[1]!)
  const used = (name: string) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(code) || prefixes.some(prefix => name.startsWith(prefix))
  const classes = new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.(dt-[\w-]+)/g)].map(match => match[1]!))
  expect([...classes].filter(name => !used(name))).toEqual([])
})

it('gives every chain state of a Ticket mark a color, in both themes', () => {
  // 2026-12-06：已完成(followup 未了结) 绿色、待核查 紫色（浅色 violet-600、深色 violet-400）、维修 红色。
  expect(css).toContain(".dt-stage[data-state='done'] { color: var(--dsw-alias-state-success-primary); }")
  expect(css).toContain(".dt-stage[data-state='verifying'] { color: var(--dsw-static-violet-600); }")
  expect(css).toContain("body[data-ds-dark-theme] .dt-stage[data-state='verifying'] { color: var(--dsw-static-violet-400); }")
  expect(css).toContain(".dt-stage[data-state='maintenance'] { color: var(--dsw-alias-state-error-primary); }")
  expect(css).toContain(".dt-state-dot[data-state='verifying'] { color: var(--dsw-static-violet-600); }")
  expect(css).toContain(".dt-state-dot[data-state='maintenance'] { color: var(--dsw-alias-state-error-primary); }")
})

it('paints the left colour bar of a Ticket row with the colour of its chain state, in both themes', () => {
  const bar = (state: string) => `.dt-list > .dt-ticket[data-state='${state}']::before`
  expect(css).toContain(bar('warning') + ' { background: var(--dsw-alias-state-warn-primary); }')
  expect(css).toContain(bar('ongoing') + ' { background: var(--dsw-alias-state-business-primary); }')
  expect(css).toContain(bar('error') + ' { background: var(--dsw-alias-state-error-primary); }')
  expect(css).toContain(bar('done') + ' { background: var(--dsw-alias-state-success-primary); }')
  expect(css).toContain(bar('verifying') + ' { background: var(--dsw-static-violet-600); }')
  expect(css).toContain('body[data-ds-dark-theme] ' + bar('verifying') + ' { background: var(--dsw-static-violet-400); }')
  expect(css).toContain(bar('maintenance') + ' { background: var(--dsw-alias-state-error-primary); }')
  const base = css.split('\n').find(line => line.startsWith('.dt-list > .dt-ticket[data-state]::before {'))
  expect(base).toContain('background: var(--dsw-alias-label-secondary);')
})

it('writes one rule per line, each selector once within its block', () => {
  const blocks: string[][] = [[]]
  for (const line of css.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(text => text.trim()).filter(Boolean)) {
    if (line === '}') { blocks.pop(); continue }
    if (/^@(media|container|supports)\b.*\{$/.test(line)) { blocks.push([]); continue }
    // A rule, or a keyframes rule with its steps, opens and closes on its line.
    expect(line).toMatch(/^[^{}]+\{[^{}]*\}$|^@keyframes [\w-]+ \{( [^{}]+ \{[^{}]*\})+ \}$/)
    if (line.startsWith('@')) continue
    const selector = line.slice(0, line.indexOf('{')).trim()
    expect(blocks.at(-1)).not.toContain(selector)
    blocks.at(-1)!.push(selector)
  }
})
