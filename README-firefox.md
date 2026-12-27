# Neurai Sign — Firefox Extension

A Firefox browser extension for managing Neurai (XNA) keys and securely signing messages using digital signatures on the Neurai blockchain.

## Features

*   **Neurai (XNA) Web Wallet**: Manage Neurai keys and addresses directly from Firefox.
*   **Multi-Account Support**: Create and switch between multiple wallet accounts.
*   **Secure Message Signing**: Sign messages via a popup approval interface with PIN protection.
*   **PIN Protection**: Encrypt your private keys with an access PIN and configurable auto-lock timeout.
*   **DApp Provider**: Injects `window.neuraiWallet` into web pages for seamless wallet interaction.
*   **Balance & Assets**: View XNA balance and Neurai asset holdings with auto-refresh.
*   **Request History**: Track all signature requests with origin, message, and timestamp.

## Build instructions

Use Node.js 24, npm 11, Bash and zip. From the extracted source archive
or the root of the repository, run

```sh
npm ci
npm run verify:libs
npm run typecheck
./build-firefox-addon.sh --pack
```

The build produces `dist/firefox/` and a versioned Firefox ZIP under `dist/`.
Pass `--source` to also create the source archive for reviewers.

`npm ci` checks the package lock and runs `sync-libs.js`. This copies browser
builds from the installed dependencies and builds Neurai Connect with
esbuild. The local RPC reader is maintained in `src/lib/NeuraiReader.js`.
The two pre-release packages under `vendor/` supply the Seldon transaction
validator and ESP32 signer. Their versions and provenance are described in
the Seldon section of `README.md`. These archives are build inputs only.

The Firefox script checks the library bundles, compiles TypeScript with
`build-ext.js`, adapts the manifest, generates a background page, and adds
the content script bridge for Firefox. The shared Seldon checks in
`src/shared/seldon.ts` are identical in the Chrome and Firefox builds.

## Installation

### Temporary (Development)

1.  Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
2.  Click "Load Temporary Add-on".
3.  Select `dist/firefox/manifest.json` from the build directory.

### From AMO (Production)

Coming soon on [addons.mozilla.org](https://addons.mozilla.org/).

## Architecture

*   **Background** (`background/background.html`): Loads the `background.js` module which manages state, message signing approval, balance polling, and RPC calls.
*   **Content Script** (`content/content.js`): Bridge between the web page and the extension. Injects `inject.js` into the page context and forwards messages to the background. Uses `cloneInto()` for Firefox Xray wrapper compatibility.
*   **Injected Script** (`content/inject.js`): Runs in the page's main world and exposes the `window.neuraiWallet` API.
*   **Popup** (`popup/`): UI for managing wallets, viewing balances, approving sign requests, and settings.

## Web API (`window.neuraiWallet`)

The extension injects a provider into web pages:

```javascript
// Check if extension is installed
window.neuraiWallet.isInstalled  // boolean (sync)

// Get the wallet address
const address = await window.neuraiWallet.getAddress();

// Sign a message (opens approval popup)
const { signature, address } = await window.neuraiWallet.signMessage("Hello Neurai");

// Verify a message signature
const valid = await window.neuraiWallet.verifyMessage(address, message, signature);

// Get wallet info
const info = await window.neuraiWallet.getInfo();
// { hasWallet, address, publicKey, network }

// Check connection / get public key
const connected = await window.neuraiWallet.isConnected();
const pubKey = await window.neuraiWallet.getPublicKey();
```

Signing requests have a longer timeout to allow user approval.

## Firefox-Specific Notes

*   Uses Manifest V3 with a **background page** (`background.html`) instead of a service worker.
*   The background page loads the compiled background module and its library imports.
*   Content script uses `cloneInto()` to pass objects across the Xray wrapper boundary between the content script and page script contexts.
*   The manifest targets Firefox 140+ on desktop and 142+ on Android.
*   The `chrome.*` compatibility namespace is used throughout for API calls, which Firefox supports natively.

## Related Packages

*   [@neuraiproject/neurai-key](https://www.npmjs.com/package/@neuraiproject/neurai-key) - Key generation and management
*   [@neuraiproject/neurai-message](https://www.npmjs.com/package/@neuraiproject/neurai-message) - Message signing and verification
*   [@neuraiproject/neurai-reader](https://www.npmjs.com/package/@neuraiproject/neurai-reader) - Blockchain RPC reader
*   [@neuraiproject/neurai-lock](https://www.npmjs.com/package/@neuraiproject/neurai-lock) - Authentication via wallet signatures

## License

This project is licensed under the Apache License 2.0 - see the [LICENSE](LICENSE) file for details.
