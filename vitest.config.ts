import { defineConfig } from 'vitest/config';
export default defineConfig({test: {include: ['tests/unit/**/*.test.ts', 'tests/collector/**/*.test.mjs'], environment: 'node', setupFiles: ['tests/unit/setup.ts'], restoreMocks: true}});
