import js from '@eslint/js';
import globals from 'globals';
import json from '@eslint/json';
import markdown from '@eslint/markdown';
import css from '@eslint/css';
import { defineConfig } from 'eslint/config';
import html from 'eslint-plugin-html';
import eslintConfigPrettier from 'eslint-config-prettier';

export default defineConfig([
    {
        ignores: [
            'playwright-report/**',
            'test-results/**',
            'test/report/**',
            'test/results/**',
            'test/visual/snapshots/**',
        ],
    },
    {
        ignores: [
            '**/node_modules/**',
            '**/.venv*/**',
            '**/venv*/**',
            '**/dist/**',
            '**/build/**',
            '**/coverage/**',
            '**/test/data/**',
            '**/package-lock.json',
        ],
    },
    {
        files: ['**/*.{js,mjs,cjs}'],
        plugins: { js },
        extends: ['js/recommended'],
        languageOptions: { globals: globals.node },
    },
    { files: ['**/*.js'], languageOptions: { sourceType: 'commonjs' } },
    {
        files: ['**/*.json'],
        plugins: { json },
        language: 'json/json',
        extends: ['json/recommended'],
    },
    {
        files: ['**/*.jsonc'],
        plugins: { json },
        language: 'json/jsonc',
        extends: ['json/recommended'],
    },
    {
        files: ['**/*.json5'],
        plugins: { json },
        language: 'json/json5',
        extends: ['json/recommended'],
    },
    {
        files: ['**/*.md'],
        plugins: { markdown },
        language: 'markdown/gfm',
        extends: ['markdown/recommended'],
    },
    { files: ['**/*.css'], plugins: { css }, language: 'css/css', extends: ['css/recommended'] },
    { files: ['**/*.html'], plugins: { html } },
    { files: ['test/**/*.js'], languageOptions: { globals: globals.mocha } },

    eslintConfigPrettier, // MUST BE LAST
]);
