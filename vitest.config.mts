import { defineConfig } from 'vitest/config'

// The probe alert prints Kuala Lumpur time; a UTC host clock lets the oracle
// tell a dropped time zone apart. Worker threads share the process time zone,
// so it is set here, before any worker starts.
process.env.TZ = 'UTC'

export default defineConfig({
  test: { include: ['oracles/**/*.oracle.mjs'] },
})
