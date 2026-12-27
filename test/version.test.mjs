import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

test('the page API and its ready event match the installed extension version', () => {
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const {version} = JSON.parse(read('package.json'));
  assert.equal(JSON.parse(read('src/manifest.json')).version, version);
  const window = {};
  let ready;
  runInNewContext(read('src/content/inject.js'), {
    window,
    document: {
      addEventListener() {},
      dispatchEvent(event) { if (event.type === 'neuraiWalletReady') ready = event.detail; }
    },
    CustomEvent
  });
  assert.equal(window.neuraiWallet.version, version);
  assert.equal(ready.version, version);
});
