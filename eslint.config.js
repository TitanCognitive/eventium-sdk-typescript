// Flat config. The rule set is deliberately small: the type-checker and the
// test suite already carry most of the weight, so eslint here is for the
// things neither of them sees.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.test.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // An unused argument named with a leading underscore is intentional.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      // `?? ''` on a value the contract types as optional is correct, not a
      // sign of a missing non-null assertion.
      '@typescript-eslint/prefer-nullish-coalescing': 'off',
    },
  },
  {
    files: ['test/**/*.ts', 'docs/examples/**/*.ts'],
    rules: {
      // Tests deliberately pass wrong types to check the runtime guard, and
      // examples log.
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      'no-console': 'off',
    },
  },
  { ignores: ['dist/**', 'node_modules/**', '*.config.ts', '*.config.js'] },
);
