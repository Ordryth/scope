import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/.turbo/**', '**/migrations/**', '**/node_modules/**',
    'apps/frontend/.next*/**', 'apps/frontend/test-results/**', 'apps/frontend/playwright-report/**',
    'apps/frontend/next-env.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
