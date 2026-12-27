# Neurai Sign Extension

A browser extension for managing Neurai (XNA) keys and securely signing messages. Available for Chrome and Firefox.

## Features

*   **Neurai (XNA) Web Wallet**: Browser extension for managing Neurai keys and addresses.
*   **Multi-Account Support**: Create and switch between multiple wallet accounts.
*   **Secure Message Signing**: Implements the Neurai protocol for signing messages via a popup approval interface.
*   **PIN Protection**: Encrypt your private keys with an access PIN and auto-lock timeout.
*   **DApp Provider**: Injects `window.neuraiWallet` into web pages for seamless wallet interaction.
*   **Balance & Assets**: View XNA balance and Neurai asset holdings with auto-refresh.
*   **Request History**: Track all signature requests with origin, message, and timestamp.
*   **Cross-Browser**: Supports Chrome (Manifest V3 service worker) and Firefox (Manifest V3 background page).
*   **Neurai Connect**: Add the NeuraiWallet mobile app as an account by scanning a QR code; the phone keeps the keys and signs.

## Development

### Prerequisites

*   Node.js 22.18 or higher (the tests load the TypeScript sources directly)
*   npm

### Setup

1.  Clone the repository.
2.  Install dependencies:
    ```bash
    npm install
    ```

### Scripts

*   `npm run dev`: Starts the Vite development server for the test page.
*   `npm run build`: Builds both the extension and the test application.
*   `npm run build:ext`: Builds only the extension source files into `dist/extension/`.
*   `npm run pack`: Builds the extension and packages it into `dist/neurai-sign-extension.<manifest-version>.zip` for distribution.
*   `npm run sync-libs`: Synchronizes required libraries into the extension source.

### Loading in Chrome

1.  Run `npm run build:ext` or `npm run build`.
2.  Open Chrome and navigate to `chrome://extensions/`.
3.  Enable "Developer mode" in the top right corner.
4.  Click "Load unpacked" and select the `dist/extension/` directory (or `src/` for development).

### Loading in Firefox

1.  Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
2.  Click "Load Temporary Add-on".
3.  Select `firefox/manifest.json`.

## Architecture

```
src/          Chrome extension (Manifest V3 service worker)
firefox/      Firefox extension (Manifest V3 background page)
test-app/     Independent npm packages (@neuraiproject/*)
test-page/    Test pages for the extension API
```

*   **Background Script** (`background/`): Manages state, handles message signing approval, balance polling, and RPC calls. Chrome uses a service worker; Firefox uses a background page.
*   **Content Script** (`content/content.js`): Bridge between the web page and the extension. Injects `inject.js` into the page and forwards messages to the background.
*   **Injected Script** (`content/inject.js`): Runs in the page context and exposes the `window.neuraiWallet` API.
*   **Popup** (`popup/`): UI for managing keys, viewing balances, approving sign requests, and settings.
*   **Styles** (`styles/`): `neurai-theme.css` holds the colors, radii, shadows and fonts shared by every page. It follows the Neurai web wallet and the explorers, in light and dark. The Inter font is bundled (`styles/fonts/`, SIL OFL 1.1), so no page loads a font from the network.
*   **Libraries** (`lib/`): browser bundles of the `@neuraiproject/*` packages, copied from `node_modules` by `sync-libs.js` and checked byte for byte by `verify-libs.js`. `NeuraiConnect.js` is built with esbuild from `@neuraiproject/neurai-connect`, `@neuraiproject/neurai-connect-core` and `qrcode` (`neurai-connect-bundle.js`), because those packages ship no browser bundle. `NeuraiReader.js` is maintained in this repository.

## Web API (`window.neuraiWallet`)

The extension injects a provider into web pages that exposes the following API:

```javascript
// Check if extension is installed
window.neuraiWallet.isInstalled  // boolean (sync)

// Get the wallet address
const address = await window.neuraiWallet.getAddress();
// Returns: string | null

// Sign a message (opens approval popup)
const { signature, address } = await window.neuraiWallet.signMessage("Hello Neurai");
// Returns: { signature: string, address: string }

// Verify a message signature
const valid = await window.neuraiWallet.verifyMessage(address, message, signature);
// Returns: boolean

// Get wallet info
const info = await window.neuraiWallet.getInfo();
// Returns: { hasWallet: boolean, address: string|null, publicKey: string|null, network: string }

// Check if wallet is connected
const connected = await window.neuraiWallet.isConnected();
// Returns: boolean

// Get the public key
const pubKey = await window.neuraiWallet.getPublicKey();
// Returns: string | null
```

All async methods have a 30-second timeout.

## Networks and address types

Each account stores a network label, which `getInfo().network` returns. The labels predate `@neuraiproject/neurai-key` 5, which reuses some of them for other address types, so the extension maps them before every library call (`src/shared/networks.ts`):

| Label | Network | Address type | Example | neurai-key 5 label |
|---|---|---|---|---|
| `xna` | Mainnet | Legacy, `m/44'/1900'` | `N…` | `xna-legacy` |
| `xna-legacy` | Mainnet | Legacy, coin type 0 `m/44'/0'` | `N…` | `xna-old-legacy` |
| `xna-test` | Testnet | Legacy, `m/44'/1'` | `t…` | `xna-legacy-test` |
| `xna-ecdsa-test` | Testnet | ECDSA witness v3, `m/84'/1'` | `tnq1r…` | `xna-test` |
| `xna-pq-test` | Testnet | Post-quantum witness v2 (ML-DSA-44) | `tpq1z…` | `xna-pq-test` |

`xna-ecdsa` and `xna-pq` exist but are not offered for new accounts: the witness families are not active on mainnet. On the testnet, every family is active from block 10.

Message signatures follow the node's `signmessage` for each type. ECDSA witness and post-quantum v2 signatures are bound to the address, so a signature made for one address type does not verify for another.

### Testnet reset (2026-11-05)

The testnet was restarted from a new genesis block, `000000c710413a4265a996d30c86043aedef6a563900f1bc43fea61d5b2dc77d` (the previous reset, of 2026-09-26, had `0000008b384aeffecdab182575dc4e86c9f07f90318c65088532660ed9a8a021`). Funds, transactions and assets of the previous testnets do not exist on the new one. Its Neurai Connect chain id is `bip122:000000c710413a4265a996d30c86043a`. Version 3 transactions announce reference inputs with serialization flag `0x02`; without them they have the plain layout.

*   **RPC check.** Before using an RPC endpoint, the extension checks its genesis block with `getblockhash(0)`. A node of another chain, including the testnet before the reset, is refused with an error that names the RPC URL to fix in Settings.
*   **Asset marker.** Asset outputs use the marker that the node reports in `getblockchaininfo.asset_marker`: `rvn` up to block 9 and `xna` from block 10. A testnet RPC that does not report it is refused.
*   **Existing accounts.** Legacy accounts keep their addresses. A software testnet PQ account used the AuthScript v1 address of earlier releases (`tnq1p…`), which current nodes reject. On first load, the extension changes it to the witness v2 address of the same key (`tpq1z…`). The stored keys still sign, and no PIN is needed for this change. A hardware PQ account keeps the v1 family that the device signs, written as `tnc1p…`.
*   **Recipients.** Send refuses an address in the old `nq1p…` / `tnq1p…` form and asks for the current address. The same destination is now written `nc1p…` / `tnc1p…`.

### Partial-fill orders (0.15.1)

Ships `@neuraiproject/neurai-scripts` 0.10.0 and `@neuraiproject/neurai-sign-transaction` 3.2.0. Order covenants now bind their fill branches to input 0, which stops a buyer from draining an order through a foreign input 0. The covenant-cancel approval only accepts orders with that binding; orders built with earlier libraries must be cancelled with 0.15.0. ECDSA witness sellers (`tnq1r…`) cancel with their account key, and the approval names the refund destination by the account's address when it is the account's own script, in every address family.

### Version-3 previous transactions (0.15.2)

Ships `@neuraiproject/neurai-sign-esp32` 0.7.2. Privacy pools and state threads create Neurai version-3 transactions (NIP-014 reference inputs). A PSBT carries every previous transaction, and the earlier library could not read version 3, so signing over Neurai Connect (or with NeuraiHW) a transaction that spent one of their outputs failed with "Transaction has unexpected data". The PSBT is now built and finalized with the Neurai transaction codec. NeuraiWallet must read version-3 previous transactions too before it can sign such a request.

### Neurai PSBT and order cancellation over Neurai Connect (0.16.0)

Ships `@neuraiproject/neurai-create-transaction` 0.9.3, `@neuraiproject/neurai-sign-transaction` 3.3.1 and `@neuraiproject/neurai-sign-esp32` 0.8.1, which read and write PSBTs in the Neurai profile (BIP-174 version 0 whose transactions use the Neurai serialization) instead of the Bitcoin `Psbt` of bitcoinjs-lib.

*   **Cancel an order from NeuraiWallet.** A Neurai Connect account (Legacy or ECDSA witness) can cancel its partial-fill sell orders: the PSBT carries the order's covenant as `witnessScript`, NeuraiWallet signs the covenant's cancel branch with the account key, and the signing window shows what the order holds and where each output goes, read from the PSBT. NeuraiWallet 1.1.8 or later is needed. Orders cancelled with a post-quantum key are refused with a clear message.
*   **Version 3 everywhere.** Raw transactions are read with the codec of `neurai-create-transaction` (`src/shared/codec.ts`), so a version-3 transaction (NIP-014 reference inputs) is read, merged and compared like any other. The check that the signed transaction is the one that was sent now covers its version, locktime and reference inputs too.
*   **Hardware wallets.** Same flows. A transaction the device firmware cannot sign (version 3, a version-3 previous transaction, a covenant input) is refused with a message before anything is sent to the device. A signature whose sighash type differs from the one requested is an error; it is no longer adjusted.

### Testnet reset of 2026-11-05 and reference inputs by flag (0.16.1)

Ships `@neuraiproject/neurai-create-transaction` 0.10.0, `@neuraiproject/neurai-scripts` 0.12.0, `@neuraiproject/neurai-sign-transaction` 3.5.0, `@neuraiproject/neurai-sign-esp32` 0.8.2, `@neuraiproject/neurai-key` 5.0.4, `@neuraiproject/neurai-reader` 0.2.2 and `@neuraiproject/neurai-assets` 1.8.4.

*   **New testnet.** The RPC check expects genesis `000000c710413a4265a996d30c86043aedef6a563900f1bc43fea61d5b2dc77d` and Neurai Connect uses chain `bip122:000000c710413a4265a996d30c86043a`. A node, a dApp or a wallet still on the 2026-09-26 testnet is refused.
*   **Version 3.** Reference inputs are announced by flag `0x02` of the extended serialization; a version-3 transaction without them is encoded, identified and signed as in 1.0.7. Version-3 transactions of the previous testnet no longer read.

### Seldon testnet signing (0.17.0)

The extension signs the transparent funding input of an unsigned Seldon
deposit prepared by a trusted wallet. Call `signRawTransaction` with the
unsigned hex, the single funding UTXO and `ALL`. The amount in the UTXO is
in XNA. The extension verifies the endpoint's genesis, independent
activation at height 10, verifier profile, confirmed funding transaction,
ownership, fee and deposit template. Only testnet ECDSA v3 and PQ v2
accounts can fund deposits through this signer.

Before confirming, compare the displayed private amount, fee and total
with the wallet that created the note. The public transaction cannot tell
you who owns the private note. Never approve a deposit supplied by an
untrusted site. Keep spending keys, read keys, payment proofs and private
history in the Seldon wallet. Use that wallet to create private transfers
and withdrawals.

When an ESP32 signs a PSBT spending a withdrawal payout, the extension
asks the device for its capabilities first. The device must advertise
`seldon_v1_prevout`. Existing firmware can still sign ordinary transactions.
Support on a paired phone depends on its own PSBT signing implementation.

The browser bundle derives the Connect testnet chain ID from the same
genesis as the RPC check. The upstream 0.0.2 SDK exports an older testnet
constant. Existing sessions for previous testnets are not reused as new ones.

### Published Seldon dependencies (0.17.1)

Use `npm ci` to install the locked npm packages. The extension ships the
browser builds of `neurai-create-transaction` 0.10.3,
`neurai-sign-esp32` 0.14.0 and `neurai-sign-transaction` 3.6.3.
The installation runs `sync-libs.js`. Before building, `npm run verify:libs`
checks the installed bundle versions against the declared ranges and the
lockfile, then compares the shipped files with the installed packages.

## Neurai Connect accounts

In the onboarding, **Connect NeuraiWallet** adds the NeuraiWallet mobile app as an account. It works like WalletConnect:

1.  Choose Mainnet or Testnet and press **Show QR code**.
2.  Scan the code with NeuraiWallet and approve the connection on the phone. The traffic goes end-to-end encrypted through the relay at `wss://relay.neurai.org/v1`.
3.  Choose one of the addresses that NeuraiWallet shared, then press **Add**.

The extension stores the address, its public key (when the wallet shares it) and the session. It stores no private key and no recovery phrase.

| Operation | Neurai Connect account |
|---|---|
| Balance, assets and history | Yes, from the RPC. With the account key, over every receive and change address of the account. |
| `signMessage` from a site | Yes. A window shows the request and NeuraiWallet asks for approval on the phone. The extension checks the returned signature before it hands it to the site. |
| `verifyMessage`, `getAddress`, `getInfo` | Yes. `getInfo().walletType` is `connect`. |
| `signRawTransaction`, Send, Assets and DePIN | Only when the session settled `signPsbt` and the account is Legacy or ECDSA witness. Otherwise the extension refuses these requests up front and hides those tabs. |
| Backup | Not applicable: the keys stay in NeuraiWallet. |

A session lasts 7 days, and either side can revoke it. When it has ended, the next signature request shows a new QR code in the signing window. Once the same NeuraiWallet approves it, the account moves to the new session and the request continues. Only one NeuraiWallet signature request can be pending at a time.

### Transactions over Neurai Connect (`signPsbt`)

The session proposal lists `getAccountAddresses` and `signMessage` as required methods, and `signPsbt` and `neurai_getAccountXpub` as optional ones. NeuraiWallet settles an optional method only when the chosen wallet implements it. Legacy and ECDSA witness software wallets implement both. Transactions are turned on for the account only when the session settled `signPsbt`. They stay off for post-quantum accounts, because a PSBT has no field for an ML-DSA-44 signature.

To sign a transaction, the signing window:

1.  Reads every prevout with `getrawtransaction` from the account's RPC, after checking the genesis block, and builds a PSBT (Neurai profile) that carries each prevout as `nonWitnessUtxo`. The input of an order this account cancels also carries the order's covenant as `witnessScript` (`src/shared/connect-psbt.ts`).
2.  Sends `signPsbt` with `signInputs` listing only the inputs of this account. Each entry names the address whose key signs it (the address that owns the prevout, or the account's address for an order it cancels) and uses `sighashTypes: [1]`; `broadcast` is `false`.
3.  Combines the answer with the PSBT it sent (a field they disagree on is an error) and finalizes only this account's inputs. A Legacy input gets a P2PKH scriptSig. An ECDSA witness v3 input gets the witness `[0x02, signature, compressed public key, 0x51]`. A covenant input keeps the cancel witness NeuraiWallet built.
4.  Extracts the transaction with the other inputs left open, then restores the ones another signer had already unlocked, such as the seller's input in a swap. It then checks that the transaction has the same version, outpoints, sequences, outputs, reference inputs and locktime. The background checks this again before it answers the site.

Before it signs, NeuraiWallet shows every output with its address and asset, what comes back to the wallet, what leaves it and the fee. It signs only its own inputs with SIGHASH_ALL and never broadcasts. A wallet that settles `signPsbt` but answers it with error 4200 has the method removed from the account, and transactions are turned off until a new session settles it.

### Following the whole NeuraiWallet account (`neurai_getAccountXpub`)

NeuraiWallet uses a new receive address per payment and a new change address per spend, so one address is not the whole account. When the session offers `neurai_getAccountXpub`, the review step shows **Follow every address of this NeuraiWallet account**, which is ticked by default. On **Add**, NeuraiWallet asks the user to share the account extended public key: `m/44'/coin'/0'` for Legacy, `m/84'/coin'/0'` for ECDSA witness, never the master key. With it, the extension:

*   Checks that the key fits the account. The family, path and chain must match, and the session address must be one of its children.
*   Derives the receive (`0/i`) and change (`1/i`) addresses and finds the used ones with a gap limit of 20 (`getaddressdeltas` and `getaddressmempool`). The scan runs again when the balance is refreshed, at most once a minute (`src/shared/connect-account.ts`).
*   Shows the balance, assets and history of every used address, and spends their UTXOs. NeuraiWallet signs each input with the key of its own address.
*   Sends change from spends made in the extension back to the session address. The extension does not hand out new addresses.

The key reveals the balance and history of the whole account but cannot spend. If the user refuses on the phone, the account is added with its one address.

## Related Packages

*   [@neuraiproject/neurai-key](https://www.npmjs.com/package/@neuraiproject/neurai-key) - Key generation and management
*   [@neuraiproject/neurai-message](https://www.npmjs.com/package/@neuraiproject/neurai-message) - Message signing and verification
*   [@neuraiproject/neurai-reader](https://www.npmjs.com/package/@neuraiproject/neurai-reader) - Blockchain RPC reader
*   [@neuraiproject/neurai-lock](https://www.npmjs.com/package/@neuraiproject/neurai-lock) - Authentication via wallet signatures
*   [@neuraiproject/neurai-connect](https://www.npmjs.com/package/@neuraiproject/neurai-connect) - Neurai Connect SDK for sites (QR pairing and sessions with NeuraiWallet)

## License

This project is licensed under the Apache License 2.0 - see the [LICENSE](LICENSE) file for details.
