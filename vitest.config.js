import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.js'], // not the copies under .claude/worktrees
    setupFiles: ['./tests/setup.js'],
  },
});
