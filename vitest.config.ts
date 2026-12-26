import { defineConfig } from 'vitest/config'
// Share one React instance across DSH client packages and tests.
// `testTimeout` leaves room for the main Session's inbox window: a delivery waits `INBOX_WINDOW_MS` (2 s) before it goes
// out, so a test that ends tickets and asserts on what the main Session received pays one window per waiting stretch.
export default defineConfig({ resolve: { dedupe: ['react', 'react-dom'] }, test: { include: ['tests/**/*.spec.{ts,tsx}'], testTimeout: 20_000, hookTimeout: 30_000 } })
