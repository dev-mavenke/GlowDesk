import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('Overview renders its initial loading state without a callback initialization error', async () => {
  const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const vite = await createServer({
    configFile: path.join(frontendDir, 'vite.config.js'),
    root: frontendDir,
    appType: 'custom',
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
  });

  try {
    const { default: Overview } = await vite.ssrLoadModule('/src/pages/Overview.jsx');
    const markup = renderToStaticMarkup(React.createElement(Overview));
    assert.match(markup, /Gathering today/);
  } finally {
    await vite.close();
  }
});
