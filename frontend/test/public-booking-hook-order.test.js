import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('PublicBooking keeps hook order stable when salon data loads', async () => {
  const vite = await createServer({ configFile: './vite.config.js', server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  const internals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
  const originalDispatcher = internals.ReactCurrentDispatcher.current;
  const state = new Map();
  let cursor = 0;
  let firstRenderHookCount;
  let salonSetter;

  try {
    const { default: PublicBooking } = await vite.ssrLoadModule('/src/pages/PublicBooking.jsx');
    internals.ReactCurrentDispatcher.current = {
      useContext() {
        cursor += 1;
        return { matches: [{ params: { slug: 'glow-beauty-studio-fcf1ce' } }] };
      },
      useState(initial) {
        const index = cursor++;
        if (!state.has(index)) state.set(index, initial);
        const setValue = (next) => state.set(index, typeof next === 'function' ? next(state.get(index)) : next);
        if (!salonSetter && initial === null) salonSetter = setValue;
        return [state.get(index), setValue];
      },
      useEffect() { cursor += 1; },
      useMemo(factory) { cursor += 1; return factory(); },
    };

    PublicBooking(); // Initial render while the salon request is pending.
    firstRenderHookCount = cursor;
    salonSetter({
      business: { name: 'Glow Beauty Studio', address: '', description: '', phone: '' },
      services: [], staff: [], bookingRules: { max_advance_days: 30, min_notice_hours: 2 },
    });

    cursor = 0;
    const loadedPage = PublicBooking(); // Render after the successful salon response.
    assert.equal(cursor, firstRenderHookCount, 'loading and loaded renders must call the same hooks');
    const markup = renderToStaticMarkup(loadedPage);
    assert.match(markup, /Glow Beauty Studio/);
    assert.match(markup, /Choose your appointment/);
  } finally {
    internals.ReactCurrentDispatcher.current = originalDispatcher;
    await vite.close();
  }
});
