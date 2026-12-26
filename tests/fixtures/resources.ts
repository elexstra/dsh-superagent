/** `orchestrator_read` resource names as matchers: `<…>` matches one path segment and `…` the rest. */
import { RESOURCES } from '../../src/app/resources.ts'

const PATTERNS = RESOURCES.map(({ name }) =>
  new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/<[^>]+>/g, '[^/\\s]+').replace('…', '.+')}$`))

/** True when `name` is a resource `orchestrator_read` lists. One definition, shared by the surface checks. */
export const matchesResource = (name: string): boolean => PATTERNS.some(pattern => pattern.test(name))
