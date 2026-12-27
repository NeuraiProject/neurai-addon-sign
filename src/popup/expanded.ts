import { checkPayoutFirmware } from '../shared/seldon.js';
// Neurai Wallet — Full-tab expanded view
// Relies on globals loaded before this script:
//   NeuraiKey, NeuraiReader, NeuraiSignTransaction, NeuraiAssets, NeuraiCreateTransaction
//   (from ../lib/ via classic <script> tags)
import { NEURAI_CONSTANTS } from '../shared/constants.js';
import { NEURAI_UTILS } from '../shared/utils.js';
import {
  parseRawTransaction,
  parseRawTransactionInputs,
  parseRawTransactionOutputs
} from '../shared/parse-raw-tx.js';
import { computeTxid, resolveExplorerTxUrl } from '../shared/explorer.js';
import {
  isTestnetNetwork,
  isPQNetwork,
  toKeyNetwork,
  networkLabel,
  walletFamily,
  expectedGenesis,
  estimateTxVbytes,
  prevoutKind,
  feeSatsForVbytes,
  dustThresholdSats,
  obsoleteAddressMessage,
} from '../shared/networks.js';
import { assertRpcChain, jsonRpc } from '../shared/chain-identity.js';
import { runWalletMigrations } from '../shared/migrations.js';
import {
  clearConnectStorage,
  closeConnectClient,
  connectSignsTransactions,
  getConnectClient,
  readStoredConnectSession
} from '../shared/neurai-connect.js';
import { refreshConnectAddresses, walletAddressSet, watchesConnectAccount } from '../shared/connect-account.js';
import { bindResetButtons, elem, option, syncResetButtons } from '../shared/dom.js';
import { renderQr } from '../shared/qr.js';
import { signerBadge, type SignerBadge } from '../shared/signer-badge.js';
import {
  formatAmountParts,
  renderAmount,
  formatAssetAmount,
  formatSatoshisToXna,
  xnaToSatoshis,
  satoshisToXna,
  amountText,
  requireAmountText,
} from './expanded/format.js';
import {
  isLikelyBurnAddress,
  resolveBurnOperationType,
  findExpectedBurnAddress,
  findXnaEnvelope,
} from './expanded/burn-detection.js';
import {
  getAssetType,
  normalizeAssetsFromRpc,
  cloneAssetOutputs,
  normalizeAssetOutputEntries,
  asObjectRecord,
  asStringValue,
  asOptionalStringValue,
  asBooleanFlag,
  asOptionalNumberValue,
  asBigIntValue,
  logicalAssetQuantityToRaw,
  rescaleLocalRawBuildParams,
  toTxInputs,
  maybeIpfsHash,
  findLogicalOutput,
  findTransferOutput,
  inferLocalOperationTypeFromOutputs,
  parseUniqueAddresses,
  isAuthScriptAddress,
  normalizeQualifierTags,
  tokenizeVerifier,
  evaluateVerifierAgainstTags,
  explainSimpleVerifierFailure,
} from './expanded/asset-utils.js';
import { resolveAssetMarker, createAssetMarkerCache } from './expanded/asset-marker.js';
import { createConfirmPreparing } from './expanded/confirm-preparing.js';
import { supportsDepin } from './expanded/depin-networks.js';
import {
  parseDepinAssets, manageableDepinParents, toDeviceRows, pruneDeviceSelection,
  blockingReasonForFreeze, depinParent,
  type DepinAsset, type DepinHolder, type DeviceMode
} from './expanded/depin.js';
import {
  loadHolders, toHolderRows, pruneSelection, selectableAddresses,
  type HolderListing, type FreezeMode
} from './expanded/holder-picker.js';
import { restrictedCandidates, keepExistingAssets } from './expanded/restricted-assets.js';
import { addressLines, accountChips } from './expanded/receive.js';
import { checkRpcEndpoint, describeRpcCheck, rpcCheckTone } from './expanded/rpc-check.js';
import { state } from './expanded/state.js';
import { elements } from './expanded/elements.js';
import type { EncryptedSecret, Theme, WalletSettings } from '../types/index.js';

(function () {
  'use strict';

  const C = NEURAI_CONSTANTS;

  // ── Persistent HW device connection ─────────────────────────────────────
  let hwDevice: NeuraiESP32Instance | null = null; // NeuraiESP32 instance, kept alive while expanded is open
  let hwStatusInterval: ReturnType<typeof setInterval> | null = null;
  let copyAddressFeedbackTimeout: ReturnType<typeof setTimeout> | null = null;
  let copyQrFeedbackTimeout: ReturnType<typeof setTimeout> | null = null;
  // What the receive QR was drawn for (address and size): a new account or a
  // card of another width redraws it.
  let receiveQrKey = '';
  const RECEIVE_QR_MAX = 264;
  const PAGE_SIZE = 5;
  const DEBUG_AUTHSCRIPT_SIGN = false;
  const DEBUG_ASSET_OPS = false;
  /**
   * Times each phase between pressing a button and the confirmation modal, and
   * counts the RPC round trips each one costs.
   *
   * Asset operations spend nearly all their time waiting on the node, not
   * computing, so the useful question is always "how many calls, and were they
   * sequential?". Turn this on and read the console: it prints a table per
   * operation.
   */
  const DEBUG_TIMING = true;

  const ASSET_FEES: Record<string, number> = {
    ROOT: 1000,
    SUB: 200,
    UNIQUE: 10,
    QUALIFIER: 2000,
    RESTRICTED: 3000,
    DEPIN: 10,
    REISSUE: 200,
    REISSUE_RESTRICTED: 200,
  };
  const localAssetUnitsCache = new Map<string, number>();
  const AUTHSCRIPT_NULL_ASSET_MODE: NeuraiCreateTransactionNullAssetDestinationMode = 'strict';

  let verifiedChangePinCurrent = '';

  // ── Initialization ─────────────────────────────────────────────────────────

  async function init() {
    await loadState();
    await loadSessionPinState();
    await tryRestoreSessionPin();
    NEURAI_UTILS.applyTheme(state.settings);
    bindEvents();
    startLockWatch();

    if (state.wallet && state.wallet.address) {
      if (isAddonLocked()) {
        openUnlockModal();
        return;
      }
      showWalletSection();
      startAutoRefresh();
      await refreshBalance();
    } else {
      stopAutoRefresh();
      // Redirect to onboarding
      window.location.href = chrome.runtime.getURL('onboarding/welcome.html');
      return;
    }
  }

  // ── Events ─────────────────────────────────────────────────────────────────

  function bindEvents() {
    if (elements.openSettingsBtn) elements.openSettingsBtn.addEventListener('click', openSettingsModal);
    elements.refreshBtn.addEventListener('click', handleRefresh);
    if (elements.closeSettingsBtn) elements.closeSettingsBtn.addEventListener('click', closeSettingsModal);
    if (elements.saveSettingsBtn) elements.saveSettingsBtn.addEventListener('click', handleSaveSettings);
    if (elements.resetSettingsBtn) elements.resetSettingsBtn.addEventListener('click', handleResetSettings);
    if (elements.openChangePinBtn) elements.openChangePinBtn.addEventListener('click', openChangePinModal);
    if (elements.cancelChangePinBtn) elements.cancelChangePinBtn.addEventListener('click', closeChangePinModal);
    if (elements.verifyChangePinBtn) elements.verifyChangePinBtn.addEventListener('click', handleVerifyChangePin);
    if (elements.backChangePinBtn) elements.backChangePinBtn.addEventListener('click', showChangePinCurrentStep);
    if (elements.saveChangePinBtn) elements.saveChangePinBtn.addEventListener('click', handleSaveChangedPin);
    if (elements.openBackupBtn) elements.openBackupBtn.addEventListener('click', openBackupModal);
    if (elements.removeWalletBtn) elements.removeWalletBtn.addEventListener('click', openRemoveConfirmModal);
    elements.themeSegmented?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-theme-value]') as HTMLElement | null;
      if (btn) previewTheme(btn.dataset.themeValue as Theme);
    });
    elements.lockNowSettingsBtn?.addEventListener('click', handleLockNow);
    document.querySelectorAll<HTMLButtonElement>('[data-test-chain]').forEach((btn) => {
      btn.addEventListener('click', () => testRpcConnection(btn.dataset.testChain as 'mainnet' | 'testnet', btn));
    });
    // A test result speaks for the URL it tested: another URL makes it stale.
    const chainOfField = (input: HTMLElement) =>
      (input.closest('.settings-network') as HTMLElement | null)?.dataset.chain as 'mainnet' | 'testnet' | undefined;
    if (elements.settingsModal) bindResetButtons(elements.settingsModal, (input) => clearRpcTestStatus(chainOfField(input)));
    for (const input of [elements.rpcMainnet, elements.rpcTestnet]) {
      input?.addEventListener('input', () => clearRpcTestStatus(chainOfField(input)));
    }
    if (elements.settingsModal) {
      elements.settingsModal.addEventListener('click', (e) => {
        if (e.target === elements.settingsModal) closeSettingsModal();
      });
    }
    if (elements.closeBackupBtn) elements.closeBackupBtn.addEventListener('click', closeBackupModal);
    if (elements.changePinCurrentInput) {
      elements.changePinCurrentInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') handleVerifyChangePin();
      });
    }
    if (elements.changePinConfirmInput) {
      elements.changePinConfirmInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') handleSaveChangedPin();
      });
    }
    if (elements.changePinModal) {
      elements.changePinModal.addEventListener('click', (e) => {
        if (e.target === elements.changePinModal) closeChangePinModal();
      });
    }
    if (elements.backupUnlockBtn) elements.backupUnlockBtn.addEventListener('click', handleBackupUnlock);
    if (elements.backupCopyMnemonicBtn) elements.backupCopyMnemonicBtn.addEventListener('click', copyBackupMnemonic);
    if (elements.toggleBackupWifBtn) elements.toggleBackupWifBtn.addEventListener('click', toggleBackupWifVisibility);
    if (elements.backupCopyWifBtn) elements.backupCopyWifBtn.addEventListener('click', copyBackupWif);
    if (elements.cancelRemoveBtn) elements.cancelRemoveBtn.addEventListener('click', closeRemoveConfirmModal);
    if (elements.confirmRemoveBtn) elements.confirmRemoveBtn.addEventListener('click', handleConfirmRemoveAccount);
    if (elements.backupPinInput) {
      elements.backupPinInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') handleBackupUnlock();
      });
    }
    if (elements.backupModal) {
      elements.backupModal.addEventListener('click', (e) => {
        if (e.target === elements.backupModal) closeBackupModal();
      });
    }
    if (elements.removeConfirmModal) {
      elements.removeConfirmModal.addEventListener('click', (e) => {
        if (e.target === elements.removeConfirmModal) closeRemoveConfirmModal();
      });
    }
    elements.copyAddressBtn.addEventListener('click', copyAddress);
    elements.addressQrBtn?.addEventListener('click', openAddressQr);
    elements.receiveQrBtn?.addEventListener('click', openAddressQr);
    elements.addressQrCloseBtn?.addEventListener('click', closeAddressQr);
    elements.addressQrCopyBtn?.addEventListener('click', copyAddressFromQr);
    elements.addressQrModal?.addEventListener('click', (e) => {
      if (e.target === elements.addressQrModal) closeAddressQr();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !elements.addressQrModal?.classList.contains('hidden')) closeAddressQr();
    });
    elements.addressPrivacyBtn?.addEventListener('click', toggleAddressPrivacy);
    // The card changes width with the window (and from 0 when it first shows).
    if (elements.receiveQrWrap && 'ResizeObserver' in window) {
      new ResizeObserver(() => drawReceiveQr()).observe(elements.receiveQrWrap);
    }
    document.querySelectorAll<HTMLButtonElement>('.hero-actions [data-goto]').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchPortfolioView(btn.dataset.goto!);
        document.querySelector('.portfolio-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
    if (elements.changeAccountBtn) elements.changeAccountBtn.addEventListener('click', handleChangeAccount);
    if (elements.newAccountBtn) elements.newAccountBtn.addEventListener('click', handleCreateNewAccount);
    if (elements.assetsPrevBtn) elements.assetsPrevBtn.addEventListener('click', () => changeAssetsPage(-1));
    if (elements.assetsNextBtn) elements.assetsNextBtn.addEventListener('click', () => changeAssetsPage(1));
    if (elements.assetsFilterBar) elements.assetsFilterBar.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('.assets-filter-btn') as HTMLElement | null;
      if (!btn || !btn.dataset.filter) return;
      state.assetsFilter = btn.dataset.filter;
      state.assetsPage = 0;
      elements.assetsFilterBar!.querySelectorAll('.assets-filter-btn').forEach(b => {
        b.classList.toggle('active', (b as HTMLElement).dataset.filter === state.assetsFilter);
      });
      renderAssetsList();
    });
    if (elements.portfolioViewTabs) {
      elements.portfolioViewTabs.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest('.portfolio-view-tab') as HTMLElement | null;
        if (!btn || !btn.dataset.view) return;
        switchPortfolioView(btn.dataset.view);
      });
    }
    if (elements.sendModeToggle) {
      elements.sendModeToggle.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest('.asset-mode-btn') as HTMLElement | null;
        if (!btn || !btn.dataset.mode) return;
        setSendMode(btn.dataset.mode);
      });
    }
    if (elements.sendAddRecipientBtn) {
      elements.sendAddRecipientBtn.addEventListener('click', () => addSendRecipient());
    }
    if (elements.sendRecipients) {
      elements.sendRecipients.addEventListener('click', (e) => {
        const removeBtn = (e.target as HTMLElement).closest('.send-recipient-remove') as HTMLElement | null;
        if (!removeBtn) return;
        const row = removeBtn.closest('.send-recipient-row') as HTMLElement | null;
        if (row) row.remove();
        ensureAtLeastOneSendRecipient();
      });
    }
    if (elements.sendSubmitBtn) elements.sendSubmitBtn.addEventListener('click', handleSendSubmit);
    if (elements.sendNewBtn) elements.sendNewBtn.addEventListener('click', resetSendForm);
    addSendRecipient();
    if (elements.historyPrevBtn) elements.historyPrevBtn.addEventListener('click', () => changeHistoryPage(-1));
    if (elements.historyNextBtn) elements.historyNextBtn.addEventListener('click', () => changeHistoryPage(1));
    if (elements.recentMovementsPrevBtn) elements.recentMovementsPrevBtn.addEventListener('click', () => changeRecentMovementsPage(-1));
    if (elements.recentMovementsNextBtn) elements.recentMovementsNextBtn.addEventListener('click', () => changeRecentMovementsPage(1));
    if (elements.hwReconnectBtn) elements.hwReconnectBtn.addEventListener('click', handleHwReconnect);
    elements.unlockForgotPinLink.addEventListener('click', openUnlockResetView);
    elements.unlockForgotPinLink.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openUnlockResetView();
      }
    });
    elements.unlockResetInput.addEventListener('input', () => {
      elements.unlockResetMessage.textContent = '';
    });
    elements.unlockResetInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        handleResetAddonDataAndClose();
      }
    });
    elements.unlockResetCancelBtn.addEventListener('click', showUnlockMainView);
    elements.unlockResetConfirmBtn.addEventListener('click', handleResetAddonDataAndClose);
    elements.unlockConfirmBtn.addEventListener('click', handleUnlock);

    const sessionActivityEvents = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
    sessionActivityEvents.forEach((eventName) => {
      document.addEventListener(eventName, () => { touchUnlockSession(); }, { passive: true });
    });
    bindCreateAsset();
    bindDepinPanel();
  }

  // ── Section visibility ─────────────────────────────────────────────────────

  function showSetupSection() {
    stopAutoRefresh();
    // Redirect to onboarding page
    window.location.href = chrome.runtime.getURL('onboarding/welcome.html');
  }

  function showWalletSection() {
    if (isAddonLocked()) {
      openUnlockModal();
      return;
    }
    elements.refreshBtn.style.display = '';
    if (elements.setupSection) elements.setupSection.classList.add('hidden');
    elements.mnemonicSection.classList.add('hidden');
    elements.walletSection.classList.remove('hidden');
    renderWalletInfo();
    renderHistory();
    // Here, not just on account switch: this is the point every path with a
    // loaded wallet goes through — boot, unlock, import — and the DEPIN tab
    // starts hidden waiting to learn which network we are on.
    updateDepinTabVisibility();
    updateTransactionTabsVisibility();
    renderConnectCard();
    touchUnlockSession(true);
    startAutoRefresh();

    // The popup's "All settings" link lands here with #settings.
    if (location.hash === '#settings') {
      history.replaceState(null, '', location.pathname);
      openSettingsModal();
    }

    const wallet = state.wallet || {};
    if (wallet.walletType === 'hardware') {
      startHwStatusMonitor();
    } else {
      stopHwStatusMonitor();
      if (elements.hardwareCard) {
        elements.hardwareCard.classList.add('hidden');
        elements.hardwareCard.classList.remove('hardware-card--connected', 'hardware-card--disconnected');
      }
    }
  }

  // ── History ────────────────────────────────────────────────────────────────

  function renderHistory() {
    elements.historyList.innerHTML = '';
    const activeAccount = state.accounts && state.accounts[state.activeAccountId];
    const history = (activeAccount as Record<string, unknown> & { history?: unknown[] })?.history || [];
    const totalPages = Math.max(1, Math.ceil(history.length / PAGE_SIZE));
    state.historyPage = Math.min(state.historyPage, totalPages - 1);

    if (history.length === 0) {
      elements.historyEmpty.classList.remove('hidden');
      elements.historyList.appendChild(elements.historyEmpty);
      updatePager(elements.historyPager, elements.historyPageLabel, elements.historyPrevBtn, elements.historyNextBtn, 0, 0);
      return;
    }

    elements.historyEmpty.classList.add('hidden');
    const pageItems = paginateItems(history, state.historyPage);
    pageItems.forEach(item => {
      const el = document.createElement('div');
      el.className = 'history-item';

      const isRawTx = (item as Record<string, unknown>).type === 'raw_tx';

      // Header: origin + date
      const header = document.createElement('div');
      header.className = 'history-item-header';
      const dateStr = new Date((item as Record<string, unknown>).timestamp as number).toLocaleString();
      header.replaceChildren(
        elem('span', { class: 'history-item-origin' }, String((item as Record<string, unknown>).origin ?? '')),
        elem('span', null, dateStr)
      );

      // Type badge row
      const meta = document.createElement('div');
      meta.className = 'history-item-meta';
      if (isRawTx) {
        const rawTxLabel = getRawTxHistoryLabel(item);
        meta.replaceChildren(
          elem('span', { class: 'history-item-badge history-item-badge--rawtx' }, rawTxLabel),
          elem('span', { class: 'history-item-meta-detail' }, ['Sighash: ', elem('strong', null, String((item as Record<string, unknown>).sighashType as string || 'ALL'))]),
          elem('span', { class: 'history-item-meta-detail' }, ['Inputs: ', elem('strong', null, String((item as Record<string, unknown>).inputCount ?? '?'))])
        );
      } else {
        meta.innerHTML = `<span class="history-item-badge history-item-badge--msg">MSG</span>`;
      }

      el.appendChild(header);
      el.appendChild(meta);

      if (isRawTx) {
        const signedHex = ((item as Record<string, unknown>).signedTxHex as string) || ((item as Record<string, unknown>).txHex as string) || '';

        // Explorer link (populated async once the txid is computed).
        const explorerLink = document.createElement('a');
        explorerLink.className = 'history-item-explorer-link hidden';
        explorerLink.target = '_blank';
        explorerLink.rel = 'noopener noreferrer';
        explorerLink.textContent = 'View on explorer ↗';
        el.appendChild(explorerLink);

        const txNetwork = (activeAccount as Record<string, unknown> | undefined)?.network as string | undefined;
        if (signedHex) {
          computeTxid(signedHex).then((txid) => {
            if (!txid) return;
            const url = resolveExplorerTxUrl(txNetwork, txid, state.settings as WalletSettings | null);
            if (!url) return;
            explorerLink.href = url;
            explorerLink.title = `tx ${txid}`;
            explorerLink.classList.remove('hidden');
          }).catch(() => { /* swallow: explorer link is best-effort */ });
        }

        // Expandable raw TX hex block
        const expandBtn = document.createElement('button');
        expandBtn.className = 'history-item-expand-btn';
        expandBtn.type = 'button';
        expandBtn.innerHTML = `<svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor"><path d="M5 7L1 3h8L5 7z"/></svg> Show raw TX`;

        const details = document.createElement('div');
        details.className = 'history-item-details hidden';

        const txLabel = document.createElement('div');
        txLabel.className = 'history-item-details-label';
        txLabel.textContent = 'Signed transaction hex:';

        const txHex = document.createElement('div');
        txHex.className = 'history-item-sig history-item-txhex';
        txHex.textContent = signedHex;

        details.appendChild(txLabel);
        details.appendChild(txHex);

        expandBtn.addEventListener('click', () => {
          const hidden = details.classList.toggle('hidden');
          // Static literals per branch (literals are not flagged by the validator).
          if (hidden) {
            expandBtn.innerHTML = `<svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor"><path d="M5 7L1 3h8L5 7z"/></svg> Show raw TX`;
          } else {
            expandBtn.innerHTML = `<svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor"><path d="M5 3l4 4H1L5 3z"/></svg> Hide raw TX`;
          }
        });

        el.appendChild(expandBtn);
        el.appendChild(details);
      } else {
        const msg = document.createElement('div');
        msg.className = 'history-item-msg';
        msg.title = (item as Record<string, unknown>).message as string;
        msg.textContent = (item as Record<string, unknown>).message as string;

        const sig = document.createElement('div');
        sig.className = 'history-item-sig';
        sig.textContent = (item as Record<string, unknown>).signature as string;

        el.appendChild(msg);
        el.appendChild(sig);
      }

      elements.historyList.appendChild(el);
    });
    updatePager(elements.historyPager, elements.historyPageLabel, elements.historyPrevBtn, elements.historyNextBtn, state.historyPage, totalPages);
  }

  // ── Balance & display ──────────────────────────────────────────────────────

  async function handleRefresh() {
    await loadState();
    NEURAI_UTILS.applyTheme(state.settings);
    if (state.wallet && state.wallet.address) {
      showWalletSection();
      await refreshBalance();
    } else {
      showSetupSection();
    }
  }

  function openSettingsModal() {
    stopAutoRefresh();
    syncSettingsForm();
    clearSettingsFeedback();
    elements.settingsModal?.classList.remove('hidden');
  }

  function closeSettingsModal() {
    elements.settingsModal?.classList.add('hidden');
    clearSettingsFeedback();
    // A theme picked but not saved was only a preview.
    NEURAI_UTILS.applyTheme(state.settings || C.DEFAULT_SETTINGS);
    if (hasActiveWallet() && !isAddonLocked()) startAutoRefresh();
  }

  function syncSettingsForm() {
    const settings = state.settings || C.DEFAULT_SETTINGS;
    if (elements.themeMode) elements.themeMode.value = String(settings.theme || C.DEFAULT_SETTINGS.theme);
    syncThemeSegmented();
    if (elements.rpcMainnet) elements.rpcMainnet.value = String(settings.rpcMainnet || '');
    if (elements.rpcTestnet) elements.rpcTestnet.value = String(settings.rpcTestnet || '');
    if (elements.explorerMainnet) elements.explorerMainnet.value = String(settings.explorerMainnet || '');
    if (elements.explorerTestnet) elements.explorerTestnet.value = String(settings.explorerTestnet || '');
    if (elements.settingsModal) syncResetButtons(elements.settingsModal);
    if (elements.lockTimeoutMinutes) {
      elements.lockTimeoutMinutes.value = String(
        NEURAI_UTILS.normalizeLockTimeoutMinutes(settings.lockTimeoutMinutes)
      );
    }
    syncPinSettingsUI();
    syncAboutSettings();
    clearRpcTestStatus();
  }

  function syncPinSettingsUI() {
    const walletType = state.wallet?.walletType;
    const keysElsewhere = walletType === 'hardware'
      ? 'This account signs on the ESP32: its keys never leave the device.'
      : walletType === 'connect' ? 'This account signs in NeuraiWallet: its keys stay on the phone.' : '';
    if (elements.openBackupBtn) {
      elements.openBackupBtn.disabled = !!keysElsewhere;
      elements.openBackupBtn.title = keysElsewhere;
    }
    if (elements.backupHint) {
      elements.backupHint.textContent = keysElsewhere
        || 'Recovery phrase and private key of the active account. Asks for the PIN.';
    }
    const pinSet = !!state.settings?.pinHash;
    if (elements.pinStatusPill) {
      elements.pinStatusPill.textContent = pinSet ? 'On' : 'Not set';
      elements.pinStatusPill.classList.toggle('active', pinSet);
    }
    if (elements.openChangePinBtn) elements.openChangePinBtn.disabled = !pinSet;
    if (elements.lockNowSettingsBtn) elements.lockNowSettingsBtn.disabled = !pinSet || !hasActiveWallet();
  }

  /** The theme buttons follow the hidden field the form saves. */
  function syncThemeSegmented() {
    const current = elements.themeMode?.value || C.DEFAULT_SETTINGS.theme;
    elements.themeSegmented?.querySelectorAll<HTMLElement>('[data-theme-value]').forEach((btn) => {
      const selected = btn.dataset.themeValue === current;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-checked', String(selected));
    });
  }

  /** Show a theme at once; it is kept on Save and undone on close. */
  function previewTheme(theme: Theme) {
    if (!elements.themeMode) return;
    elements.themeMode.value = theme;
    syncThemeSegmented();
    NEURAI_UTILS.applyTheme({ ...state.settings, theme });
  }

  function syncAboutSettings() {
    if (elements.aboutVersion) elements.aboutVersion.textContent = chrome.runtime.getManifest().version;
    if (elements.aboutAccounts) {
      elements.aboutAccounts.textContent = `${getConfiguredAccountIds().length} of ${C.MAX_ACCOUNTS}`;
    }
    const network = state.wallet ? String(state.wallet.network || 'xna') : '';
    if (elements.aboutActive) {
      elements.aboutActive.textContent = state.wallet
        ? `Neurai_${state.activeAccountId} · ${networkLabel(network)}`
        : 'None';
    }
    const activeChain = network ? (isTestnetNetwork(network) ? 'testnet' : 'mainnet') : '';
    document.querySelectorAll<HTMLElement>('.settings-network').forEach((block) => {
      block.querySelector('.settings-active-chip')?.classList.toggle('hidden', block.dataset.chain !== activeChain);
    });
  }

  function rpcStatusElement(chain: 'mainnet' | 'testnet') {
    return chain === 'mainnet' ? elements.rpcMainnetStatus : elements.rpcTestnetStatus;
  }

  function clearRpcTestStatus(only?: 'mainnet' | 'testnet') {
    for (const chain of only ? [only] : ['mainnet', 'testnet'] as const) {
      const status = rpcStatusElement(chain);
      if (!status) continue;
      status.textContent = '';
      status.removeAttribute('data-tone');
    }
  }

  /**
   * Ask the RPC typed in the form (or the default) for its genesis block and
   * height, without saving anything.
   */
  async function testRpcConnection(chain: 'mainnet' | 'testnet', button: HTMLButtonElement) {
    const status = rpcStatusElement(chain);
    if (!status) return;
    const input = chain === 'mainnet' ? elements.rpcMainnet : elements.rpcTestnet;
    const name = chain === 'mainnet' ? 'Mainnet' : 'Testnet';
    let url: string;
    try {
      url = normalizeOptionalUrl(input?.value || '') || (chain === 'mainnet' ? C.RPC_URL : C.RPC_URL_TESTNET);
      // A custom host needs its permission before the extension can reach it.
      await ensureRpcPermissions({ ...state.settings, rpcMainnet: chain === 'mainnet' ? url : '', rpcTestnet: chain === 'testnet' ? url : '' });
    } catch (error) {
      status.textContent = (error as Error).message;
      status.dataset.tone = 'bad';
      return;
    }
    button.disabled = true;
    status.textContent = `Asking ${new URL(url).host}…`;
    status.dataset.tone = 'busy';
    const network = chain === 'mainnet' ? 'xna' : 'xna-test';
    const result = await checkRpcEndpoint(
      (method, params) => jsonRpc(url, method, params, 'neurai-settings-test'),
      expectedGenesis(network),
      { requireAssetMarker: chain === 'testnet' }
    );
    button.disabled = false;
    status.textContent = describeRpcCheck(result, name);
    status.dataset.tone = rpcCheckTone(result);
  }

  /** End the session now: the PIN is asked again before anything else. */
  async function handleLockNow() {
    if (!state.settings?.pinHash || !hasActiveWallet()) return;
    state.unlockUntil = 0;
    await persistSessionPin('');
    await chrome.storage.local.set({ [C.UNLOCK_UNTIL_KEY]: 0 });
    closeSettingsModal();
    stopAutoRefresh();
    openUnlockModal();
  }

  function openChangePinModal() {
    verifiedChangePinCurrent = '';
    if (elements.changePinCurrentInput) elements.changePinCurrentInput.value = '';
    if (elements.changePinNewInput) elements.changePinNewInput.value = '';
    if (elements.changePinConfirmInput) elements.changePinConfirmInput.value = '';
    if (elements.changePinCurrentError) elements.changePinCurrentError.textContent = '';
    if (elements.changePinNewError) elements.changePinNewError.textContent = '';
    showChangePinCurrentStep();
    elements.changePinModal?.classList.remove('hidden');
    window.setTimeout(() => elements.changePinCurrentInput?.focus(), 0);
  }

  function closeChangePinModal() {
    verifiedChangePinCurrent = '';
    elements.changePinModal?.classList.add('hidden');
    if (elements.changePinCurrentError) elements.changePinCurrentError.textContent = '';
    if (elements.changePinNewError) elements.changePinNewError.textContent = '';
  }

  function showChangePinCurrentStep() {
    verifiedChangePinCurrent = '';
    elements.changePinCurrentView?.classList.remove('hidden');
    elements.changePinNewView?.classList.add('hidden');
    if (elements.changePinNewInput) elements.changePinNewInput.value = '';
    if (elements.changePinConfirmInput) elements.changePinConfirmInput.value = '';
    if (elements.changePinCurrentError) elements.changePinCurrentError.textContent = '';
    if (elements.changePinNewError) elements.changePinNewError.textContent = '';
    window.setTimeout(() => elements.changePinCurrentInput?.focus(), 0);
  }

  function showChangePinNewStep() {
    elements.changePinCurrentView?.classList.add('hidden');
    elements.changePinNewView?.classList.remove('hidden');
    if (elements.changePinNewError) elements.changePinNewError.textContent = '';
    window.setTimeout(() => elements.changePinNewInput?.focus(), 0);
  }

  async function handleVerifyChangePin() {
    if (elements.changePinCurrentError) elements.changePinCurrentError.textContent = '';
    const currentPin = (elements.changePinCurrentInput?.value || '').trim();

    try {
      if (!state.settings?.pinHash) throw new Error('PIN is not configured.');
      if (!currentPin) throw new Error('Current PIN is required.');
      const currentHash = await NEURAI_UTILS.hashText(currentPin);
      if (currentHash !== state.settings.pinHash) throw new Error('Current PIN is invalid.');
      verifiedChangePinCurrent = currentPin;
      showChangePinNewStep();
    } catch (error) {
      if (elements.changePinCurrentError) {
        elements.changePinCurrentError.textContent = (error as Error).message;
      }
    }
  }

  async function handleSaveChangedPin() {
    if (elements.changePinNewError) elements.changePinNewError.textContent = '';
    const newPin = (elements.changePinNewInput?.value || '').trim();
    const confirmPin = (elements.changePinConfirmInput?.value || '').trim();

    try {
      if (!verifiedChangePinCurrent) throw new Error('Verify your current PIN first.');
      if (newPin.length < 4 || newPin.length > 20) throw new Error('PIN must be 4 to 20 characters.');
      if (newPin !== confirmPin) throw new Error('PIN confirmation does not match.');

      await reencryptAllWalletKeys(verifiedChangePinCurrent, newPin);
      state.settings = {
        ...state.settings,
        pinHash: await NEURAI_UTILS.hashText(newPin)
      };
      await persistSessionPin(newPin);
      await unlockForConfiguredTimeout();
      await saveAccountsData(newPin);
      await saveSettings();
      await notifySettingsUpdated();
      closeChangePinModal();
      setSettingsFeedback('PIN updated.', 'success');
    } catch (error) {
      if (elements.changePinNewError) {
        elements.changePinNewError.textContent = (error as Error).message;
      }
    }
  }

  function setSettingsFeedback(message: string, type: 'success' | 'error') {
    if (!elements.settingsFeedback) return;
    elements.settingsFeedback.textContent = message;
    elements.settingsFeedback.classList.remove('hidden', 'is-success', 'is-error');
    elements.settingsFeedback.classList.add(type === 'success' ? 'is-success' : 'is-error');
  }

  function clearSettingsFeedback() {
    if (!elements.settingsFeedback) return;
    elements.settingsFeedback.textContent = '';
    elements.settingsFeedback.classList.add('hidden');
    elements.settingsFeedback.classList.remove('is-success', 'is-error');
  }

  async function handleSaveSettings() {
    try {
      state.settings = {
        ...state.settings,
        theme: (elements.themeMode?.value || C.DEFAULT_SETTINGS.theme) as Theme,
        rpcMainnet: normalizeOptionalUrl(elements.rpcMainnet?.value || ''),
        rpcTestnet: normalizeOptionalUrl(elements.rpcTestnet?.value || ''),
        explorerMainnet: normalizeOptionalExplorerUrl(elements.explorerMainnet?.value || ''),
        explorerTestnet: normalizeOptionalExplorerUrl(elements.explorerTestnet?.value || ''),
        lockTimeoutMinutes: NEURAI_UTILS.normalizeLockTimeoutMinutes(elements.lockTimeoutMinutes?.value)
      };

      await ensureRpcPermissions(state.settings);
      await saveAccountsData();
      await saveSettings();
      await notifySettingsUpdated();
      NEURAI_UTILS.applyTheme(state.settings);
      syncPinSettingsUI();
      setSettingsFeedback('Settings saved.', 'success');

      if (hasActiveWallet() && !isAddonLocked()) {
        await refreshBalance();
      }

      window.setTimeout(() => closeSettingsModal(), 500);
    } catch (error) {
      setSettingsFeedback('Invalid settings: ' + (error as Error).message, 'error');
    }
  }

  async function handleResetSettings() {
    state.settings = {
      ...C.DEFAULT_SETTINGS,
      pinHash: state.settings?.pinHash || ''
    };
    syncSettingsForm();
    await saveSettings();
    await notifySettingsUpdated();
    NEURAI_UTILS.applyTheme(state.settings);
    setSettingsFeedback('Default settings restored.', 'success');

    if (hasActiveWallet() && !isAddonLocked()) {
      await refreshBalance();
    }
  }

  function openBackupModal() {
    if (state.wallet?.walletType === 'hardware') {
      setSettingsFeedback('Hardware wallet secrets stay on the device.', 'error');
      return;
    }
    if (state.wallet?.walletType === 'connect') {
      setSettingsFeedback('The keys of this account stay in NeuraiWallet.', 'error');
      return;
    }
    if (!elements.backupModal) return;
    elements.backupModal.classList.remove('hidden');
    elements.backupAuthSection?.classList.remove('hidden');
    elements.backupDataSection?.classList.add('hidden');
    if (elements.backupPinInput) elements.backupPinInput.value = '';
    if (elements.backupError) elements.backupError.textContent = '';
    if (!state.settings?.pinHash) {
      revealBackupData().catch((error) => {
        if (elements.backupError) elements.backupError.textContent = 'Unable to load backup: ' + (error as Error).message;
      });
      return;
    }
    if (elements.backupPinInput) elements.backupPinInput.focus();
  }

  function closeBackupModal() {
    elements.backupModal?.classList.add('hidden');
    elements.backupAuthSection?.classList.remove('hidden');
    elements.backupDataSection?.classList.add('hidden');
    if (elements.backupPinInput) elements.backupPinInput.value = '';
    if (elements.backupError) elements.backupError.textContent = '';
    if (elements.backupWifText) {
      elements.backupWifText.value = '';
      elements.backupWifText.type = 'password';
    }
    if (elements.toggleBackupWifBtn) elements.toggleBackupWifBtn.textContent = 'Show';
    if (elements.backupMnemonicWords) elements.backupMnemonicWords.innerHTML = '';
    elements.backupMnemonicGroup?.classList.add('hidden');
    elements.backupPassphraseGroup?.classList.add('hidden');
    if (elements.backupPassphraseText) elements.backupPassphraseText.textContent = '';
  }

  async function handleBackupUnlock() {
    const entered = (elements.backupPinInput?.value || '').trim();
    if (!entered) {
      if (elements.backupError) elements.backupError.textContent = 'PIN is required.';
      return;
    }

    const hash = await NEURAI_UTILS.hashText(entered);
    if (hash !== state.settings.pinHash) {
      if (elements.backupError) elements.backupError.textContent = 'Invalid PIN.';
      return;
    }

    await revealBackupData(entered);
  }

  async function revealBackupData(pin = '') {
    try {
      const active = getActiveWalletData();
      if (!active) throw new Error('No active wallet to backup');

      let wif = String(active.privateKey || '');
      if (!wif && active.privateKeyEnc && pin) {
        wif = await NEURAI_UTILS.decryptTextWithPin(active.privateKeyEnc as EncryptedSecret, pin);
      }

      let mnemonicStr = String(active.mnemonic || '');
      if (!mnemonicStr && active.mnemonicEnc && pin) {
        mnemonicStr = await NEURAI_UTILS.decryptTextWithPin(active.mnemonicEnc as EncryptedSecret, pin);
      }

      let passphraseStr = String(active.passphrase || '');
      if (!passphraseStr && active.passphraseEnc && pin) {
        passphraseStr = await NEURAI_UTILS.decryptTextWithPin(active.passphraseEnc as EncryptedSecret, pin);
      }

      if (elements.backupWifText) elements.backupWifText.value = wif;
      if (elements.backupMnemonicWords) {
        const words = mnemonicStr ? mnemonicStr.trim().split(/\s+/) : [];
        elements.backupMnemonicWords.replaceChildren(...words.map((word, index) =>
          elem('span', { class: 'mnemonic-word' }, [elem('span', { class: 'mnemonic-word-num' }, String(index + 1)), word])
        ));
        elements.backupMnemonicGroup?.classList.toggle('hidden', words.length === 0);
      }

      if (elements.backupPassphraseText) elements.backupPassphraseText.textContent = passphraseStr;
      elements.backupPassphraseGroup?.classList.toggle('hidden', !passphraseStr);
      elements.backupAuthSection?.classList.add('hidden');
      elements.backupDataSection?.classList.remove('hidden');
      if (elements.backupError) elements.backupError.textContent = '';
    } catch (error) {
      if (elements.backupError) elements.backupError.textContent = 'Decryption failed: ' + (error as Error).message;
    }
  }

  async function copyBackupMnemonic() {
    const words = Array.from(elements.backupMnemonicWords?.querySelectorAll('.mnemonic-word') || [])
      .map((node) => node.textContent?.replace(/^\d+/, '').trim() || '')
      .filter(Boolean)
      .join(' ');
    if (!words) return;
    await navigator.clipboard.writeText(words);
  }

  async function copyBackupWif() {
    const wif = elements.backupWifText?.value || '';
    if (!wif) return;
    await navigator.clipboard.writeText(wif);
  }

  function toggleBackupWifVisibility() {
    if (!elements.backupWifText || !elements.toggleBackupWifBtn) return;
    const hidden = elements.backupWifText.type === 'password';
    elements.backupWifText.type = hidden ? 'text' : 'password';
    elements.toggleBackupWifBtn.textContent = hidden ? 'Hide' : 'Show';
  }

  function openRemoveConfirmModal() {
    if (elements.removeConfirmText) {
      elements.removeConfirmText.textContent =
        'This action permanently deletes all configured accounts, secret keys and the current PIN.';
    }
    elements.removeConfirmModal?.classList.remove('hidden');
  }

  function closeRemoveConfirmModal() {
    elements.removeConfirmModal?.classList.add('hidden');
  }

  async function handleConfirmRemoveAccount() {
    await resetAddonData();
    closeRemoveConfirmModal();
    closeSettingsModal();
    window.location.href = chrome.runtime.getURL('onboarding/welcome.html');
  }

  function renderWalletInfo() {
    if (!state.wallet) return;
    const network = (state.wallet.network || 'xna') as string;
    elements.networkValue.textContent = networkLabel(network);
    elements.accountValue.textContent = 'Neurai_' + state.activeAccountId;
    renderAccountChips();
    renderReceiveAddress(state.wallet.address as string || '');
    renderSignerBadge();
    updateChangeAccountButton();
  }

  /**
   * Next to the network in the header: where an account without keys here
   * signs (Neurai HW or Neurai Connect), and whether that signer is reachable.
   */
  function renderSignerBadge(): void {
    const wallet = state.wallet as Record<string, unknown> | null;
    const walletType = wallet?.walletType as string | undefined;
    paintSignerBadge(signerBadge(walletType, walletType === 'hardware' ? { hwConnected: !!(hwDevice && hwDevice.connected) } : {}));
    if (walletType !== 'connect') return;
    readStoredConnectSession(C.CONNECT_STORAGE_PREFIX, String(wallet!.connectSessionTopic || ''))
      .then((session) => {
        if (!isConnectAccount()) return;
        paintSignerBadge(signerBadge('connect', { sessionExpiresAt: session ? session.expiry * 1000 : 0 }));
      })
      .catch(() => { });
  }

  function paintSignerBadge(badge: SignerBadge | null): void {
    const el = elements.signerBadge;
    if (!el) return;
    el.classList.toggle('hidden', !badge);
    if (!badge) return;
    el.dataset.kind = badge.kind;
    el.dataset.state = badge.state;
    el.title = badge.title;
    el.setAttribute('aria-label', badge.title);
    if (elements.signerLabel) elements.signerLabel.textContent = badge.label;
  }

  /** Family, wallet type and, for a followed NeuraiWallet account, its address count. */
  function renderAccountChips(): void {
    const wallet = state.wallet as Record<string, unknown> | null;
    if (!wallet) return;
    const walletType = wallet.walletType as string | undefined;
    const followed = watchesConnectAccount(wallet) ? ownAddresses().length : 0;
    const chips = accountChips(walletFamily(wallet.network as string), walletType, followed);
    elements.accountChips?.replaceChildren(...chips.map((label) => elem('span', { class: 'account-chip' }, label)));
  }

  /**
   * The QR filling the card, and the address under it: on one line when it
   * fits, in two halves when it does not.
   */
  function renderReceiveAddress(address: string): void {
    const lines = addressLines(address, 2);
    if (lines.length) {
      elements.addressValue.replaceChildren(...lines.map((line) => elem('span', {}, line)));
    } else {
      elements.addressValue.textContent = '--';
    }
    elements.addressQrText!.textContent = address || '--';
    elements.addressQrNetwork!.textContent = state.wallet ? networkLabel(state.wallet.network as string) : 'Receive';
    drawReceiveQr();
  }

  /** As wide as the card allows, up to RECEIVE_QR_MAX; the white plate takes 10px. */
  function drawReceiveQr(): void {
    const address = (state.wallet?.address as string) || '';
    const canvas = elements.addressQr;
    if (!address || !canvas) return;
    const room = (elements.receiveQrWrap?.clientWidth || 0) - 10;
    const size = Math.max(160, Math.min(RECEIVE_QR_MAX, room > 0 ? room : RECEIVE_QR_MAX));
    const key = `${address}@${size}`;
    if (key === receiveQrKey) return;
    receiveQrKey = key;
    renderQr(canvas, address, size, '../icons/icon128.png').catch(() => { });
  }

  function openAddressQr(): void {
    const address = (state.wallet?.address as string) || '';
    if (!address || !elements.addressQrModal || !elements.addressQrLarge) return;
    elements.addressQrModal.classList.remove('hidden');
    renderQr(elements.addressQrLarge, address, 280, '../icons/icon128.png').catch(() => { });
    elements.addressQrCloseBtn?.focus();
  }

  function closeAddressQr(): void {
    elements.addressQrModal?.classList.add('hidden');
  }

  /** Blur the address and its QR, for screen sharing; the larger QR still opens on request. */
  function toggleAddressPrivacy(): void {
    const card = elements.receiveCard;
    if (!card) return;
    const hidden = !card.classList.contains('is-private');
    card.classList.toggle('is-private', hidden);
    const label = hidden ? 'Show address and QR' : 'Hide address and QR';
    elements.addressPrivacyBtn!.setAttribute('aria-pressed', String(hidden));
    elements.addressPrivacyBtn!.setAttribute('aria-label', label);
    elements.addressPrivacyBtn!.title = label;
    (elements.copyAddressBtn as HTMLButtonElement).disabled = hidden;
    elements.addressQrBtn!.disabled = hidden;
  }

  function copyAddressFromQr(): void {
    const address = (state.wallet?.address as string) || '';
    const button = elements.addressQrCopyBtn;
    if (!address || !button) return;
    const label = button.querySelector('.copy-btn-label')!;
    const done = (success: boolean) => {
      button.classList.toggle('is-success', success);
      label.textContent = success ? 'Copied' : 'Could not copy';
      if (copyQrFeedbackTimeout) clearTimeout(copyQrFeedbackTimeout);
      copyQrFeedbackTimeout = setTimeout(() => {
        button.classList.remove('is-success');
        label.textContent = 'Copy address';
        copyQrFeedbackTimeout = null;
      }, 1400);
    };
    navigator.clipboard.writeText(address).then(() => done(true), () => done(false));
  }

  /**
   * Every address this account watches: its own, or every used address of
   * the NeuraiWallet account whose key the wallet shared. Change from spends
   * made here goes back to the first one, the session address.
   */
  function ownAddresses(): string[] {
    const wallet = state.wallet as Record<string, unknown> | null;
    const set = walletAddressSet(wallet);
    return set.length > 0 ? set : (wallet?.address ? [String(wallet.address)] : []);
  }

  /** Rescan a shared NeuraiWallet account (at most once a minute unless forced). */
  async function refreshOwnAddresses(force = false): Promise<void> {
    const wallet = state.wallet as Record<string, unknown> | null;
    if (!wallet || !watchesConnectAccount(wallet)) return;
    const cache = await refreshConnectAddresses(
      wallet,
      buildRpcFn(String(wallet.network || 'xna')),
      { accounts: C.ACCOUNTS_KEY, activeWallet: C.STORAGE_KEY },
      force
    );
    if (cache && state.wallet) state.wallet = { ...state.wallet, connectAddresses: cache };
  }

  async function refreshBalance() {
    if (isAddonLocked()) {
      openUnlockModal();
      return;
    }
    if (!state.wallet || !state.wallet.address) return;
    if (state.isRefreshingBalance) return;

    state.isRefreshingBalance = true;

    elements.statusValue.textContent = 'Loading…';

    applyReaderConfig(state.wallet.network as string || 'xna');

    try {
      await refreshOwnAddresses();
      renderAccountChips();
      if (isConnectAccount()) renderSignerBadge();
      const addresses = ownAddresses();
      const balanceData = await NeuraiReader.getNeuraiBalance(addresses);
      const balance = NeuraiReader.formatBalance(balanceData!.balance);

      // Mempool/pending query may fail for AuthScript addresses (RPC 500).
      // Isolate so that a mempool error does not prevent the confirmed balance from displaying.
      let pending = '0';
      try {
        const pendingDelta = await NeuraiReader.getPendingBalanceFromAddressMempool(addresses, 'XNA');
        pending = NeuraiReader.formatBalance(pendingDelta);
      } catch (_mempoolError) {
        // getaddressmempool not supported for this address type — show 0 pending
      }

      const assetBalance = await NeuraiReader.getAssetBalance(addresses);
      state.assets = normalizeAssetsFromRpc(assetBalance);
      renderAmount(elements.balanceValue, balance, '0');
      renderAmount(elements.pendingValue, pending, '0');
      renderAssetsList();
      await refreshRecentMovements();
      elements.statusValue.textContent = 'Connected';
      renderHistory();
    } catch (error) {
      elements.statusValue.textContent = 'RPC error';
      state.assets = [];
      state.recentMovements = [];
      renderAssetsList();
      renderRecentMovements();
      renderAmount(elements.balanceValue, '--', '0');
      renderAmount(elements.pendingValue, '--', '0');
    } finally {
      state.isRefreshingBalance = false;
    }
  }

  function renderAssetsList() {
    const filtered = state.assetsFilter === 'all'
      ? state.assets
      : state.assets.filter(a => getAssetType((a as { name: string }).name) === state.assetsFilter);

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    state.assetsPage = Math.min(state.assetsPage, totalPages - 1);

    if (!filtered.length) {
      elements.assetsList.innerHTML = '';
      elements.assetsEmpty.classList.remove('hidden');
      updatePager(elements.assetsPager, elements.assetsPageLabel, elements.assetsPrevBtn, elements.assetsNextBtn, 0, 0);
      return;
    }
    elements.assetsEmpty.classList.add('hidden');
    const pageItems = paginateItems(filtered, state.assetsPage);
    elements.assetsList.replaceChildren(...pageItems.map((asset) => {
      const a = asset as { name: string; amountText: string };
      return elem('div', { class: 'asset-item' }, [
        elem('span', { class: 'asset-name', title: a.name }, a.name),
        elem('span', { class: 'asset-balance' }, a.amountText),
      ]);
    }));
    updatePager(elements.assetsPager, elements.assetsPageLabel, elements.assetsPrevBtn, elements.assetsNextBtn, state.assetsPage, totalPages);
  }

  async function refreshRecentMovements() {
    if (!state.wallet || !state.wallet.address) {
      state.recentMovements = [];
      renderRecentMovements();
      return;
    }

    try {
      // Net per transaction over every address: a spend with change to another
      // address of the account counts only what left it.
      const deltas = await NeuraiReader.getAddressDeltas(ownAddresses(), 'XNA');
      const movementMap = new Map<string, { txid: string; netSatoshis: number; height: number }>();
      for (const delta of Array.isArray(deltas) ? deltas : []) {
        const txid = (delta as Record<string, unknown>)?.txid as string;
        if (!txid) continue;
        const current = movementMap.get(txid) || {
          txid,
          netSatoshis: 0,
          height: Number((delta as Record<string, unknown>)?.height || 0)
        };
        current.netSatoshis += Number((delta as Record<string, unknown>)?.satoshis || 0);
        if (Number((delta as Record<string, unknown>)?.height || 0) > current.height) {
          current.height = Number((delta as Record<string, unknown>).height || 0);
        }
        movementMap.set(txid, current);
      }

      const txids = Array.from(movementMap.keys());
      const txs = await Promise.all(txids.map((txid) => NeuraiReader.getTransaction(txid)));
      state.recentMovements = txs
        .map((tx) => normalizeMovement(tx, movementMap.get((tx as Record<string, unknown>).txid as string)))
        .filter(Boolean)
        .sort((a, b) => (b as { sortTime: number }).sortTime - (a as { sortTime: number }).sortTime);
      renderRecentMovements();
    } catch (_) {
      state.recentMovements = [];
      renderRecentMovements();
    }
  }

  function detectAssetOp(tx: unknown, address: string) {
    const vout = ((tx as Record<string, unknown>).vout as Array<Record<string, unknown>>) || [];
    // Priority: new_asset(3) > reissue_asset(2) > transfer_asset(1)
    // A single tx can have owner token (transfer_asset) + new_asset outputs to the same address.
    // We scan all outputs for our address and keep the highest-priority match.
    const priority: Record<string, number> = { new_asset: 3, reissue_asset: 2, transfer_asset: 1 };
    let best: { opType: string; assetName: string; amount: number } | null = null;
    for (const output of vout) {
      const script = (output.scriptPubKey || {}) as Record<string, unknown>;
      const addrs = (script.addresses as string[]) || [];
      if (!addrs.includes(address)) continue;
      const type = script.type as string;
      if (!(type in priority)) continue;
      if (best && priority[type] <= priority[best.opType]) continue;
      const asset = (script.asset || {}) as Record<string, unknown>;
      const assetName = (asset.name as string) || '';
      const amount = Number(asset.amount ?? 0);
      const opType = type === 'new_asset' ? 'Issue' : type === 'reissue_asset' ? 'Reissue' : 'Transfer';
      best = { opType, assetName, amount };
    }
    return best;
  }

  function normalizeMovement(tx: unknown, movement: { txid: string; netSatoshis: number; height: number } | undefined) {
    if (!tx || !movement || !movement.txid) return null;

    const netSatoshis = Number(movement.netSatoshis || 0);
    if (!Number.isFinite(netSatoshis) || netSatoshis === 0) return null;

    const timestamp = Number((tx as Record<string, unknown>).blocktime || (tx as Record<string, unknown>).time || 0);
    const assetOp = detectAssetOp(tx, (state.wallet as Record<string, unknown>)?.address as string || '');

    let direction: string;
    let amountText: string;

    if (assetOp) {
      if (assetOp.opType === 'Issue' || assetOp.opType === 'Reissue') {
        direction = assetOp.opType;
      } else {
        direction = netSatoshis < 0 ? 'Asset Sent' : 'Asset Recv';
      }
      const qty = assetOp.amount ? assetOp.amount.toFixed(8).replace(/\.?0+$/, '') : '';
      amountText = qty ? `${assetOp.assetName} × ${qty}` : (assetOp.assetName || 'Asset');
    } else {
      direction = netSatoshis < 0 ? 'Sent' : 'Received';
      const rawAmount = Math.abs(netSatoshis) / 1e8;
      const amount = rawAmount > 0 ? Number(rawAmount).toFixed(8).replace(/\.?0+$/, '') : '0';
      amountText = amount + ' XNA';
    }

    return {
      txid: movement.txid,
      direction,
      amountText,
      timestamp: timestamp ? new Date(timestamp * 1000).toLocaleString() : 'Pending',
      confirmations: Number((tx as Record<string, unknown>).confirmations || 0),
      sortTime: timestamp || 0
    };
  }

  function renderRecentMovements() {
    elements.recentMovementsList.innerHTML = '';
    const totalPages = Math.max(1, Math.ceil(state.recentMovements.length / PAGE_SIZE));
    state.recentMovementsPage = Math.min(state.recentMovementsPage, totalPages - 1);

    if (!state.recentMovements.length) {
      elements.recentMovementsEmpty.classList.remove('hidden');
      elements.recentMovementsList.appendChild(elements.recentMovementsEmpty);
      updatePager(elements.recentMovementsPager, elements.recentMovementsPageLabel, elements.recentMovementsPrevBtn, elements.recentMovementsNextBtn, 0, 0);
      return;
    }

    elements.recentMovementsEmpty.classList.add('hidden');
    const pageItems = paginateItems(state.recentMovements, state.recentMovementsPage);
    const activeAccount = state.accounts && state.accounts[state.activeAccountId];
    const txNetwork = (activeAccount as Record<string, unknown> | undefined)?.network as string | undefined;
    elements.recentMovementsList.replaceChildren(...pageItems.map((item) => {
      const i = item as { direction: string; amountText: string; timestamp: string; confirmations: number; txid: string };
      const explorerUrl = resolveExplorerTxUrl(txNetwork, i.txid, state.settings as WalletSettings | null);
      const txidCell = explorerUrl
        ? elem('a', { class: 'movement-txid movement-txid--link', href: explorerUrl, target: '_blank', rel: 'noopener noreferrer', title: 'View on explorer' }, i.txid)
        : elem('div', { class: 'movement-txid' }, i.txid);
      return elem('div', { class: 'movement-item' }, [
        elem('div', { class: 'movement-head' }, [
          elem('span', { class: 'movement-direction movement-direction--' + i.direction.toLowerCase().replace(/\s+/g, '-') }, i.direction),
          elem('strong', null, i.amountText),
        ]),
        elem('div', { class: 'movement-meta' }, [
          elem('span', null, i.timestamp),
          elem('span', null, i.confirmations > 0 ? String(i.confirmations) + ' conf' : 'Pending'),
        ]),
        txidCell,
      ]);
    }));
    updatePager(elements.recentMovementsPager, elements.recentMovementsPageLabel, elements.recentMovementsPrevBtn, elements.recentMovementsNextBtn, state.recentMovementsPage, totalPages);
  }

  function paginateItems(items: unknown[], page: number) {
    const start = page * PAGE_SIZE;
    return items.slice(start, start + PAGE_SIZE);
  }

  function updatePager(
    container: HTMLElement | null,
    label: HTMLElement | null,
    prevBtn: HTMLButtonElement | null,
    nextBtn: HTMLButtonElement | null,
    page: number,
    totalPages: number
  ) {
    if (!container || !label || !prevBtn || !nextBtn) return;
    const hasPages = totalPages > 1;
    container.classList.toggle('hidden', !hasPages);
    label.textContent = totalPages ? (page + 1) + ' / ' + totalPages : '0 / 0';
    prevBtn.disabled = !hasPages || page <= 0;
    nextBtn.disabled = !hasPages || page >= totalPages - 1;
  }

  function changeHistoryPage(delta: number) {
    const activeAccount = state.accounts && state.accounts[state.activeAccountId];
    const history = (activeAccount as Record<string, unknown> & { history?: unknown[] })?.history || [];
    const totalPages = Math.max(1, Math.ceil(history.length / PAGE_SIZE));
    state.historyPage = Math.max(0, Math.min(totalPages - 1, state.historyPage + delta));
    renderHistory();
  }

  function changeRecentMovementsPage(delta: number) {
    const totalPages = Math.max(1, Math.ceil(state.recentMovements.length / PAGE_SIZE));
    state.recentMovementsPage = Math.max(0, Math.min(totalPages - 1, state.recentMovementsPage + delta));
    renderRecentMovements();
  }

  function changeAssetsPage(delta: number) {
    const filtered = state.assetsFilter === 'all'
      ? state.assets
      : state.assets.filter(a => getAssetType((a as { name: string }).name) === state.assetsFilter);
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    state.assetsPage = Math.max(0, Math.min(totalPages - 1, state.assetsPage + delta));
    renderAssetsList();
  }

  // --- DEPIN tab -----------------------------------------------------------
  //
  // Everything that builds a transaction goes through the same path as the
  // rest of the extension: createNeuraiAssetsClient, the confirm modal and
  // handleBroadcast. A second path would drift.

  let depinAssets: DepinAsset[] = [];
  let depinSelectedAsset = '';
  let depinHolders: DepinHolder[] = [];
  let depinMode: DeviceMode = 'FREEZE';
  let depinCardMode: 'CREATE' | 'MANAGE' | 'SEND' = 'CREATE';
  const depinSelection = new Set<string>();

  /**
   * What the tab shows. Same pattern as the Assets card: a switcher on top
   * and one section per mode. The asset list is context shared by Manage and
   * Send — you have to pick which asset to operate on — so it shows in both
   * and hides on Create, where it is beside the point.
   */
  function updateDepinCardMode(): void {
    const isCreate = depinCardMode === 'CREATE';
    const isManage = depinCardMode === 'MANAGE';
    const isSend = depinCardMode === 'SEND';

    elements.depinModeTabs!.querySelectorAll('.asset-mode-btn').forEach(btn => {
      btn.classList.toggle('active',
        (btn as HTMLElement).dataset.depinMode === depinCardMode);
    });

    elements.depinAssetsSection!.classList.toggle('hidden', isCreate);
    elements.depinCreateSection!.classList.toggle('hidden', !isCreate);
    elements.depinManageSection!.classList.toggle('hidden', !isManage);
    elements.depinSendSection!.classList.toggle('hidden', !isSend);

    if (isCreate) {
      elements.depinCardTitle!.textContent = 'Create DePIN asset';
      elements.depinCardCopy!.textContent =
        'Soulbound device assets. Create a root asset, or a sub-asset under one you own.';
    } else if (isManage) {
      elements.depinCardTitle!.textContent = 'Manage devices';
      elements.depinCardCopy!.textContent =
        'Block or unblock the devices holding an asset, mint more units, or renounce your own.';
    } else {
      elements.depinCardTitle!.textContent = 'Send to a device';
      elements.depinCardCopy!.textContent =
        'Hand units of an asset you own to a device address.';
    }

    renderDepinSelectedAsset();
  }

  /** Refreshes whatever depends on the selected asset, in the current mode. */
  function renderDepinSelectedAsset(): void {
    const asset = depinAssets.find(a => a.name === depinSelectedAsset);
    const picked = Boolean(asset);

    elements.depinManagePromptCard!.classList.toggle('hidden', picked);
    elements.depinManageBody!.classList.toggle('hidden', !picked);
    elements.depinSendPromptCard!.classList.toggle('hidden', picked);
    elements.depinSendBody!.classList.toggle('hidden', !picked);
    if (!asset) return;

    elements.depinDevicesTitle!.textContent = `Devices holding ${asset.name}`;
    elements.depinApplyBtn!.textContent = asset.owned
      ? (depinMode === 'FREEZE' ? 'Block selected' : 'Unblock selected')
      : 'Renounce my asset';
    elements.depinModeToggle!.classList.toggle('hidden', !asset.owned);
    elements.depinMintGroup!.classList.toggle('hidden', !asset.owned);

    // Handing units out requires the owner token: the node rejects any other
    // transfer with bad-txns-depin-transfer-not-by-owner. Without it we say
    // so, instead of leaving a form that can only fail.
    elements.depinSendTitle!.textContent = `Assign ${asset.name} to a device`;
    elements.depinSendBody!.classList.toggle('hidden', !asset.owned);
    if (!asset.owned) {
      elements.depinSendPromptCard!.classList.remove('hidden');
      elements.depinSendPrompt!.textContent =
        `You hold ${asset.name} but not its owner token, so only the owner can move it. ` +
        `You can renounce it under Manage.`;
    }
  }

  function depinWalletAddress(): string {
    return String((state.wallet as Record<string, unknown> | null)?.address || '');
  }

  function depinNetwork(): string {
    return ((state.wallet as Record<string, unknown> | null)?.network as string) || 'xna';
  }

  /** The tab only exists where the node supports DEPIN. */
  /** NeuraiWallet over Neurai Connect: the phone holds the keys. */
  function isConnectAccount(): boolean {
    return (state.wallet as Record<string, unknown> | null)?.walletType === 'connect';
  }

  /** A Neurai Connect account whose wallet cannot sign transactions (no `signPsbt`). */
  function isMessageOnlyConnectAccount(): boolean {
    return isConnectAccount() && !connectSignsTransactions(state.wallet as Record<string, unknown>);
  }

  /**
   * Send and Assets build transactions the account would have to sign. A
   * Neurai Connect account whose wallet has no `signPsbt` cannot, so the tabs
   * are hidden rather than offered and failing at the signing step.
   */
  function updateTransactionTabsVisibility(): void {
    const hide = isMessageOnlyConnectAccount();
    const tabs = elements.portfolioViewTabs;
    let activeHidden = false;
    tabs?.querySelectorAll('.portfolio-view-tab').forEach((btn) => {
      const view = (btn as HTMLElement).dataset.view;
      if (view !== 'send' && view !== 'assets') return;
      btn.classList.toggle('hidden', hide);
      if (hide && btn.classList.contains('active')) activeHidden = true;
    });
    // The shortcuts of the account card follow their tabs.
    document.querySelectorAll('.hero-actions [data-goto]').forEach((btn) => {
      btn.classList.toggle('hidden', hide);
    });
    if (activeHidden) switchPortfolioView('balance');
  }

  /** The NeuraiWallet card: wallet name and when the session ends. */
  function renderConnectCard(): void {
    const card = elements.connectCard;
    if (!card) return;
    const wallet = state.wallet as Record<string, unknown> | null;
    if (!isConnectAccount() || !wallet) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');
    elements.connectPeerValue!.textContent = (wallet.connectPeerName as string) || 'NeuraiWallet';
    const capability = connectSignsTransactions(wallet)
      ? 'Messages and transactions are signed in NeuraiWallet on your phone.'
      : 'Messages are signed in NeuraiWallet on your phone. Sending and asset operations are not available: this NeuraiWallet does not sign transactions over Neurai Connect.';
    const watched = watchesConnectAccount(wallet)
      ? ` Following ${ownAddresses().length} used address${ownAddresses().length === 1 ? '' : 'es'} of the account, receive and change; change from spends made here goes back to ${String(wallet.address)}.`
      : '';
    elements.connectCapabilityText!.textContent = capability + watched;
    elements.connectSessionValue!.textContent = 'Session: checking…';
    readStoredConnectSession(C.CONNECT_STORAGE_PREFIX, String(wallet.connectSessionTopic || ''))
      .then((session) => {
        if (!isConnectAccount()) return;
        const expiresAt = session ? session.expiry * 1000 : 0;
        elements.connectSessionValue!.textContent = expiresAt > Date.now()
          ? 'Session active until ' + new Date(expiresAt).toLocaleString()
          : 'Session ended: the next signature request shows a QR code to reconnect';
      })
      .catch(() => { elements.connectSessionValue!.textContent = 'Session: unknown'; });
  }

  function updateDepinTabVisibility(): void {
    const available = supportsDepin(depinNetwork()) && !isMessageOnlyConnectAccount();
    elements.depinViewTab?.classList.toggle('hidden', !available);
    if (!available && elements.depinViewTab?.classList.contains('active')) {
      switchPortfolioView('balance');
    }
  }

  function renderDepinAssets(): void {
    const list = elements.depinAssetList!;
    list.innerHTML = '';

    if (depinAssets.length === 0) {
      list.innerHTML =
        '<div class="depin-empty">No DePIN assets in this wallet yet. Create one below.</div>';
      return;
    }

    for (const asset of depinAssets) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'depin-asset-row' + (asset.name === depinSelectedAsset ? ' is-selected' : '');
      row.dataset.depth = String(Math.min(asset.depth, 3));

      const name = document.createElement('span');
      name.className = 'depin-asset-name';
      name.textContent = asset.name;

      const amount = document.createElement('span');
      amount.className = 'depin-device-amount';
      amount.textContent = asset.amount.toLocaleString();

      const role = document.createElement('span');
      role.className = `depin-badge depin-badge--${asset.owned ? 'owner' : 'holder'}`;
      role.textContent = asset.owned ? 'Owner' : 'Holder';
      role.title = asset.owned
        ? 'You hold the owner token: you can create sub-assets and block devices'
        : 'You hold units but not the owner token: you can only renounce your own';

      const action = document.createElement('span');
      action.className = 'depin-badge depin-badge--holder';
      action.textContent = asset.owned ? 'Manage' : 'Renounce';

      row.append(name, amount, role, action);
      row.addEventListener('click', () => selectDepinAsset(asset.name));
      list.appendChild(row);
    }
  }

  async function selectDepinAsset(assetName: string): Promise<void> {
    if (depinSelectedAsset !== assetName) depinSelection.clear();
    depinSelectedAsset = assetName;
    renderDepinAssets();

    // Who can do what with this asset is decided by renderDepinSelectedAsset,
    // so Manage and Send share one rule instead of two copies.
    renderDepinSelectedAsset();
    elements.depinDevicesError!.classList.add('hidden');
    elements.depinAssignError!.classList.add('hidden');
    elements.depinMintError!.classList.add('hidden');
    elements.depinDeviceList!.innerHTML =
      '<div class="depin-empty">Asking the node who holds it…</div>';

    try {
      const rpc = buildRpcFn(depinNetwork());
      const holders = await rpc('listdepinholders', [assetName]) as DepinHolder[] | null;
      if (depinSelectedAsset !== assetName) return;   // the user switched asset
      depinHolders = Array.isArray(holders) ? holders : [];
      renderDepinDevices();
    } catch (error) {
      depinHolders = [];
      elements.depinDeviceList!.innerHTML = '';
      const msg = document.createElement('div');
      msg.className = 'depin-empty';
      msg.textContent = 'Could not read the holders: ' +
        ((error as Error).message || 'unknown error');
      elements.depinDeviceList!.appendChild(msg);
    }
  }

  function renderDepinDevices(): void {
    const list = elements.depinDeviceList!;
    const hint = elements.depinDevicesHint!;
    list.innerHTML = '';

    if (depinHolders.length === 0) {
      list.innerHTML = '<div class="depin-empty">No address holds this asset yet.</div>';
      hint.textContent = '';
      return;
    }

    const still = pruneDeviceSelection(depinSelection, depinHolders, depinMode);
    depinSelection.clear();
    still.forEach(a => depinSelection.add(a));

    const me = depinWalletAddress();
    const rows = toDeviceRows(depinHolders, depinMode,
      { ownerAddress: me, formatAmount: n => n.toLocaleString() });

    for (const rowModel of rows) {
      const row = document.createElement('label');
      row.className = 'depin-device-row' + (rowModel.selectable ? '' : ' depin-device-row--blocked');

      const box = document.createElement('input');
      box.type = 'checkbox';
      box.disabled = !rowModel.selectable;
      box.checked = depinSelection.has(rowModel.address);
      box.dataset.addr = rowModel.address;
      box.addEventListener('change', () => {
        if (box.checked) depinSelection.add(rowModel.address);
        else depinSelection.delete(rowModel.address);
      });

      const addr = document.createElement('span');
      addr.className = 'depin-device-addr';
      addr.textContent = rowModel.address;
      if (rowModel.isSelf) {
        const self = document.createElement('span');
        self.className = 'depin-self';
        self.textContent = '(this wallet)';
        addr.appendChild(self);
      }

      const amount = document.createElement('span');
      amount.className = 'depin-device-amount';
      amount.textContent = rowModel.amountText;

      const badge = document.createElement('span');
      badge.className = `depin-badge depin-badge--${rowModel.stateKind}`;
      badge.textContent = rowModel.stateText;
      badge.title = rowModel.stateTitle;

      row.append(box, addr, amount, badge);
      list.appendChild(row);
    }

    const available = rows.filter(r => r.selectable).length;
    const blocked = depinHolders.filter(h => h.valid !== 1).length;
    hint.textContent =
      `${depinHolders.length} device${depinHolders.length === 1 ? '' : 's'}: ` +
      `${blocked} blocked, ${available} available to ${depinMode === 'FREEZE' ? 'block' : 'unblock'}.`;
    elements.depinSelectAll!.disabled = available === 0;
  }

  /** Reloads the wallet's assets and the parent dropdown. */
  async function refreshDepinAssets(): Promise<void> {
    const address = depinWalletAddress();
    if (!address) return;

    elements.depinRefreshBtn!.disabled = true;
    elements.depinAssetList!.innerHTML = '<div class="depin-empty">Loading…</div>';
    try {
      const rpc = buildRpcFn(depinNetwork());
      const balances = await rpc('listassetbalancesbyaddress', [address]) as Record<string, unknown> | null;
      depinAssets = parseDepinAssets(balances);
      renderDepinAssets();

      const select = elements.depinParentSelect!;
      const previous = select.value;
      select.innerHTML = '<option value="">Root asset (no parent)</option>';
      for (const parent of manageableDepinParents(balances)) {
        const opt = document.createElement('option');
        opt.value = parent;
        opt.textContent = parent;
        select.appendChild(opt);
      }
      if (previous) select.value = previous;
      updateDepinCreateHints();
    } catch (error) {
      elements.depinAssetList!.innerHTML = '';
      const msg = document.createElement('div');
      msg.className = 'depin-empty';
      msg.textContent = 'Could not load your assets: ' + ((error as Error).message || 'unknown error');
      elements.depinAssetList!.appendChild(msg);
    } finally {
      elements.depinRefreshBtn!.disabled = false;
    }
  }

  /** The full name that will be issued, depending on whether a parent is set. */
  function depinNameToCreate(): string {
    const parent = elements.depinParentSelect!.value;
    const typed = (elements.depinNewName!.value || '').trim().toUpperCase();
    if (!typed) return '';
    return parent ? `${parent}/${typed}` : `&${typed.replace(/^&/, '')}`;
  }

  function updateDepinCreateHints(): void {
    const parent = elements.depinParentSelect!.value;
    elements.depinParentHint!.textContent = parent
      ? `Spends and returns ${parent}!, the owner token of the parent`
      : 'A sub-asset spends and returns its parent\'s owner token';
    elements.depinNewName!.placeholder = parent ? 'SENSOR' : '&FLEET';
    const full = depinNameToCreate();
    elements.depinNameHint!.textContent = full
      ? `Will create ${full}`
      : '3+ characters, A-Z 0-9 _ .';
  }

  function switchPortfolioView(view: string) {
    const tabs = elements.portfolioViewTabs;
    if (!tabs) return;
    tabs.querySelectorAll('.portfolio-view-tab').forEach((btn) => {
      const isActive = (btn as HTMLElement).dataset.view === view;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    elements.portfolioBalancePanel?.classList.toggle('hidden', view !== 'balance');
    elements.portfolioSendPanel?.classList.toggle('hidden', view !== 'send');
    elements.portfolioAssetsPanel?.classList.toggle('hidden', view !== 'assets');
    elements.portfolioDepinPanel?.classList.toggle('hidden', view !== 'depin');
    if (view === 'send') populateSendAssetSelect();
    if (view === 'depin') {
      updateDepinCardMode();
      refreshDepinAssets();
    }
  }

  function setSendMode(mode: string) {
    const toggle = elements.sendModeToggle;
    if (!toggle) return;
    toggle.querySelectorAll('.asset-mode-btn').forEach((btn) => {
      btn.classList.toggle('active', (btn as HTMLElement).dataset.mode === mode);
    });
    elements.sendAssetGroup?.classList.toggle('hidden', mode !== 'asset');
    if (mode === 'asset') populateSendAssetSelect();
  }

  function populateSendAssetSelect() {
    const select = elements.sendAssetSelect;
    if (!select) return;
    const previous = select.value;
    // A DEPIN asset is not sent like any other: the node requires the owner
    // to sign it and the transaction to escort the owner token
    // (bad-txns-depin-transfer-not-by-owner). It is handed out from the DEPIN
    // tab, which knows that rule and whether you hold the token.
    const ownedAssets = ((state.assets as Array<{ name: string; amountText: string }>) || [])
      .filter(a => !a.name.startsWith('&'));
    select.replaceChildren(
      option('', '-- Select asset --'),
      ...ownedAssets.map((a) => option(a.name, a.name + ' (' + a.amountText + ')'))
    );
    if (previous && ownedAssets.some((a) => a.name === previous)) {
      select.value = previous;
    }
  }

  function addSendRecipient() {
    const container = elements.sendRecipients;
    if (!container) return;
    const row = document.createElement('div');
    row.className = 'send-recipient-row';
    row.innerHTML = `
      <input type="text" class="send-recipient-address" placeholder="Recipient address" autocomplete="off" spellcheck="false">
      <input type="number" class="send-recipient-amount" placeholder="Amount" min="0" step="any">
      <button class="btn btn-secondary btn-small send-recipient-remove" type="button" aria-label="Remove recipient">×</button>
    `;
    container.appendChild(row);
  }

  function ensureAtLeastOneSendRecipient() {
    const container = elements.sendRecipients;
    if (!container) return;
    if (container.querySelectorAll('.send-recipient-row').length === 0) addSendRecipient();
  }

  // ── Send (transfer) ───────────────────────────────────────────────────────
  //
  // Build, sign and broadcast a P2PKH payment (XNA) or asset transfer.
  // Change is always returned to the wallet's own address — Neurai Sign reuses
  // a single address per account, so we never derive a fresh change address.

  // Fee rate fallback (XNA per 1000 vbytes). Mirrors @neuraiproject/neurai-jswallet.
  // Sizes and dust limits per address family live in shared/networks.ts.
  const SEND_DEFAULT_FEE_RATE_XNA_PER_KB = 0.05;

  interface SendUtxo {
    txid: string;
    outputIndex: number;
    satoshis: number;
    address: string;
    assetName?: string;
    script?: string;
    height?: number;
  }

  interface SendBuildResult {
    rawTx: string;
    fee: number | string;
    inputs: Array<{ txid: string; vout: number; address: string; satoshis: number; assetName?: string }>;
    outputs: Array<Record<string, number | { transfer: Record<string, number> }>>;
    network: string;
    burnAmount: number;
    burnAddress: string | null;
    changeAddress: string | null;
    changeAmount: number | string | null;
    buildStrategy: 'local-builder';
  }

  function estimateSendVbytes(inputs: SendUtxo[], outputAddresses: string[]): number {
    return estimateTxVbytes(inputs.map((utxo) => prevoutKind(utxo.script, utxo.address)), outputAddresses);
  }

  async function fetchSendFeeRate(rpc: (method: string, params: unknown[]) => Promise<unknown>): Promise<number> {
    try {
      const response = await rpc('estimatesmartfee', [20]) as { feerate?: number; errors?: string[] } | null;
      if (response && !response.errors && typeof response.feerate === 'number' && response.feerate > 0) {
        return response.feerate;
      }
    } catch (_) { /* fall through to default */ }
    return SEND_DEFAULT_FEE_RATE_XNA_PER_KB;
  }

  async function fetchSendUtxos(
    rpc: (method: string, params: unknown[]) => Promise<unknown>,
    addresses: string[]
  ): Promise<SendUtxo[]> {
    // getaddressutxos without assetName returns XNA UTXOs only; asset UTXOs
    // need an explicit `assetName: '*'`. Mirrors jswallet's sweep.ts behaviour.
    const [baseRaw, assetRaw] = await Promise.all([
      rpc('getaddressutxos', [{ addresses }]).catch(() => []),
      rpc('getaddressutxos', [{ addresses, assetName: '*' }]).catch(() => []),
    ]);
    const merged = [
      ...(Array.isArray(baseRaw) ? baseRaw as Array<Record<string, unknown>> : []),
      ...(Array.isArray(assetRaw) ? assetRaw as Array<Record<string, unknown>> : []),
    ];
    const seen = new Set<string>();
    const result: SendUtxo[] = [];
    for (const entry of merged) {
      const txid = String(entry.txid);
      const outputIndex = Number(entry.outputIndex);
      const satoshis = Number(entry.satoshis);
      if (!txid || !Number.isFinite(outputIndex) || !Number.isFinite(satoshis) || satoshis <= 0) continue;
      const key = `${txid}:${outputIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        txid,
        outputIndex,
        satoshis,
        address: String(entry.address || addresses[0]),
        assetName: typeof entry.assetName === 'string' ? entry.assetName : undefined,
        script: typeof entry.script === 'string' ? entry.script : undefined,
        height: typeof entry.height === 'number' ? entry.height : undefined,
      });
    }
    return result;
  }

  function getSendXnaUtxos(utxos: SendUtxo[]): SendUtxo[] {
    return utxos.filter((u) => !u.assetName || u.assetName === 'XNA' || u.assetName === '');
  }

  function selectUtxosForSats(utxos: SendUtxo[], neededSats: bigint): SendUtxo[] {
    const selected: SendUtxo[] = [];
    let sum = 0n;
    for (const u of utxos) {
      if (sum >= neededSats) break;
      selected.push(u);
      sum += BigInt(u.satoshis);
    }
    if (sum < neededSats) {
      throw new Error(`Insufficient funds — need ${neededSats} satoshis, have ${sum}`);
    }
    return selected;
  }

  function readSendRecipients(): Array<{ address: string; amount: number }> {
    const rows = elements.sendRecipients
      ? Array.from(elements.sendRecipients.querySelectorAll<HTMLElement>('.send-recipient-row'))
      : [];
    const out: Array<{ address: string; amount: number }> = [];
    rows.forEach((row) => {
      const address = (row.querySelector('.send-recipient-address') as HTMLInputElement | null)?.value.trim() || '';
      const amountStr = (row.querySelector('.send-recipient-amount') as HTMLInputElement | null)?.value.trim() || '';
      if (!address && !amountStr) return;
      const amount = Number(amountStr);
      out.push({ address, amount });
    });
    return out;
  }

  function clearSendRecipients() {
    if (!elements.sendRecipients) return;
    elements.sendRecipients.innerHTML = '';
    addSendRecipient();
  }

  function showSendError(message: string) {
    if (!elements.sendError) return;
    elements.sendError.textContent = message;
    elements.sendError.classList.remove('hidden');
  }

  function clearSendError() {
    if (!elements.sendError) return;
    elements.sendError.textContent = '';
    elements.sendError.classList.add('hidden');
  }

  function resetSendForm() {
    clearSendRecipients();
    clearSendError();
    if (elements.sendResult) elements.sendResult.classList.add('hidden');
    if (elements.sendSubmitBtn) {
      elements.sendSubmitBtn.classList.remove('hidden');
      elements.sendSubmitBtn.disabled = false;
      elements.sendSubmitBtn.textContent = 'Send';
    }
  }

  async function handleSendSubmit() {
    if (!elements.sendSubmitBtn) return;
    clearSendError();

    // Same as create asset: the button is only disabled, and the confirm
    // modal opens right away, reporting where it is.
    elements.sendSubmitBtn.disabled = true;
    const prep = openTxConfirmPreparing('Confirm Transaction', 3);

    try {
      const wallet = state.wallet as Record<string, unknown> | null;
      if (!wallet || !wallet.address) throw new Error('No wallet loaded. Please unlock first.');
      if (isAddonLocked()) throw new Error('Wallet is locked. Unlock first.');

      const walletAddress = wallet.address as string;
      const network = (wallet.network as string) || 'xna';

      const mode = (elements.sendModeToggle?.querySelector('.asset-mode-btn.active') as HTMLElement | null)?.dataset.mode || 'xna';
      const isAssetMode = mode === 'asset';

      const recipients = readSendRecipients();
      if (recipients.length === 0) throw new Error('Add at least one recipient.');

      for (const r of recipients) {
        if (!r.address) throw new Error('Each recipient needs an address.');
        if (r.address === walletAddress || ownAddresses().includes(r.address)) throw new Error('Cannot send to your own address.');
        const obsolete = obsoleteAddressMessage(r.address);
        if (obsolete) throw new Error(obsolete);
        if (!Number.isFinite(r.amount) || r.amount <= 0) {
          throw new Error(`Invalid amount for ${r.address}: must be greater than 0.`);
        }
      }

      let assetName = '';
      if (isAssetMode) {
        assetName = (elements.sendAssetSelect?.value || '').trim();
        if (!assetName) throw new Error('Select an asset to transfer.');
      }

      setConfirmProgress(prep, 'Selecting inputs and estimating the fee…');
      const built = await buildSendTransaction({
        network,
        walletAddress,
        isAssetMode,
        assetName,
        recipients,
      });

      const rpcUrl = rpcUrlFor(network);

      setConfirmProgress(prep, 'Signing…');
      const signedHex = await signRawTx(built.rawTx, rpcUrl);

      elements.sendSubmitBtn.disabled = false;
      // Cancelada mientras se preparaba: firmada, no difundida, no se ofrece.
      if (!isPreparationCurrent(prep)) return;

      state.pendingSignedTx = {
        hex: signedHex,
        rpcUrl,
        buildResult: built as unknown as NeuraiAssetsBuildResult,
        kind: isAssetMode ? 'send-asset' : 'send-xna',
      };
      showTxConfirmModal(built as unknown as NeuraiAssetsBuildResult, signedHex);
    } catch (err) {
      const cancelled = !isPreparationCurrent(prep);
      confirmPreparing.closeIfPreparing();
      elements.sendSubmitBtn.disabled = false;
      elements.sendSubmitBtn.textContent = 'Send';
      if (cancelled) return;
      showSendError((err as Error).message || 'Unable to prepare transaction.');
    }
  }

  async function buildSendTransaction(params: {
    network: string;
    walletAddress: string;
    isAssetMode: boolean;
    assetName: string;
    recipients: Array<{ address: string; amount: number }>;
  }): Promise<SendBuildResult> {
    const { network, walletAddress, isAssetMode, assetName, recipients } = params;
    const rpc = buildRpcFn(network);

    const utxos = await fetchSendUtxos(rpc, ownAddresses());
    if (utxos.length === 0) throw new Error('No spendable UTXOs at this address.');

    const feeRate = await fetchSendFeeRate(rpc);
    const xnaUtxos = getSendXnaUtxos(utxos);

    const toAddresses = recipients.map((r) => r.address);
    const outputs: Array<Record<string, number | { transfer: Record<string, number> }>> = [];

    if (isAssetMode) {
      // Delegate the whole transfer to @neuraiproject/neurai-assets: UTXO selection, fee
      // estimation and — crucially — the DePIN owner-token spend/return that consensus
      // requires (bad-txns-depin-transfer-not-by-owner). The builder's internal
      // createrawtransaction is intercepted by createNeuraiAssetsClient and routed to the
      // local builder (operationType 'TRANSFER'); no node-side createrawtransaction is used.
      const neuraiAssets = await createNeuraiAssetsClient(rpc, {
        network,
        addresses: ownAddresses(),
        changeAddress: walletAddress,
        toAddress: walletAddress,
      });
      const result = await neuraiAssets.transferAsset({ assetName, recipients });
      return {
        rawTx: result.rawTx,
        fee: result.fee,
        inputs: (result.inputs ?? []) as SendBuildResult['inputs'],
        outputs: (result.outputs ?? []) as SendBuildResult['outputs'],
        network,
        burnAmount: 0,
        burnAddress: null,
        changeAddress: result.changeAddress ?? walletAddress,
        changeAmount: result.changeAmount ?? 0,
        buildStrategy: 'local-builder',
      };
    }

    // ─── XNA payment ─────────────────────────────────────────────────────
    const totalSendSats = recipients.reduce((acc, r) => acc + BigInt(Math.round(r.amount * 1e8)), 0n);
    if (xnaUtxos.length === 0) throw new Error('No XNA UTXOs available.');
    const totalAvailableSats = xnaUtxos.reduce((acc, u) => acc + BigInt(u.satoshis), 0n);

    // First pass: estimate with 1 input
    let selectedBase = [xnaUtxos[0]];
    const probeSize = estimateSendVbytes(selectedBase, [...toAddresses, walletAddress]);
    let feeSats = feeSatsForVbytes(probeSize, feeRate);

    // Select UTXOs to cover send + fee
    selectedBase = selectUtxosForSats(xnaUtxos, totalSendSats + feeSats);
    // Recompute fee against final input count
    const finalSize = estimateSendVbytes(selectedBase, [...toAddresses, walletAddress]);
    feeSats = feeSatsForVbytes(finalSize, feeRate);

    if (totalAvailableSats < totalSendSats + feeSats) {
      throw new Error('Insufficient XNA balance to cover amount + fee.');
    }

    const baseAvailable = selectedBase.reduce((acc, u) => acc + BigInt(u.satoshis), 0n);
    let changeSats = baseAvailable - totalSendSats - feeSats;
    if (changeSats < 0n) {
      // need more inputs
      selectedBase = selectUtxosForSats(xnaUtxos, totalSendSats + feeSats);
      const reSize = estimateSendVbytes(selectedBase, [...toAddresses, walletAddress]);
      feeSats = feeSatsForVbytes(reSize, feeRate);
      changeSats = selectedBase.reduce((a, u) => a + BigInt(u.satoshis), 0n) - totalSendSats - feeSats;
      if (changeSats < 0n) throw new Error('Insufficient XNA balance to cover amount + fee.');
    }
    // The dust limit depends on the family of the change address: 546 sats for
    // P2PKH, 3060 for PQ, 336 for ECDSA witness.
    if (changeSats > 0n && changeSats < dustThresholdSats(walletAddress)) {
      feeSats += changeSats;
      changeSats = 0n;
    }

    const payments: NeuraiCreateTransactionTxPaymentOutput[] = [];
    for (const r of recipients) {
      const valueSats = BigInt(Math.round(r.amount * 1e8));
      const dust = dustThresholdSats(r.address);
      if (valueSats < dust) {
        throw new Error(`Amount for ${r.address} is below the network dust limit for that address type (${formatSatoshisToXna(dust)} XNA).`);
      }
      payments.push({ address: r.address, valueSats });
      outputs.push({ [r.address]: r.amount });
    }
    if (changeSats > 0n) {
      payments.push({ address: walletAddress, valueSats: changeSats });
      outputs.push({ [walletAddress]: Number(changeSats) / 1e8 });
    }

    const inputs = selectedBase.map((u) => ({ txid: u.txid, vout: u.outputIndex }));
    const built = NeuraiCreateTransaction.createPaymentTransaction({ inputs, payments });

    return {
      rawTx: built.rawTx,
      fee: Number(feeSats) / 1e8,
      inputs: selectedBase.map((u) => ({
        txid: u.txid,
        vout: u.outputIndex,
        address: u.address,
        satoshis: u.satoshis,
      })),
      outputs,
      network,
      burnAmount: 0,
      burnAddress: null,
      changeAddress: walletAddress,
      changeAmount: Number(changeSats) / 1e8,
      buildStrategy: 'local-builder',
    };
  }

  function getRawTxHistoryLabel(item: unknown) {
    const i = item as Record<string, unknown>;
    const sighash = String(i?.sighashType || 'ALL').trim().toUpperCase();
    if (sighash === 'SINGLE|ANYONECANPAY') return 'Offer';
    if (isSwapUtxoConsolidation(item)) return 'UTXO Consolidation';
    if (isSwapHistoryOrigin(i?.origin as string)) return 'Purchase';
    return 'Transaction';
  }

  function isSwapUtxoConsolidation(item: unknown) {
    const i = item as Record<string, unknown>;
    return isSwapHistoryOrigin(i?.origin as string) && Number(i?.inputCount || 0) > 1;
  }

  function isSwapHistoryOrigin(origin: unknown) {
    return /swap\.neurai\.org/i.test(String(origin || ''));
  }

  function applyReaderConfig(network: string) {
    if (isTestnetNetwork(network)) NeuraiReader.setTestnet(); else NeuraiReader.setMainnet();
    const rpcUrl = isTestnetNetwork(network) ? state.settings.rpcTestnet : state.settings.rpcMainnet;
    if (rpcUrl) NeuraiReader.setURL(rpcUrl);
    NeuraiReader.setExpectedGenesis(expectedGenesis(network));
  }

  function copyAddress() {
    const address = elements.addressValue.textContent;
    if (!address || address === '--') return;
    navigator.clipboard.writeText(address)
      .then(() => showCopyAddressFeedback(true))
      .catch(() => showCopyAddressFeedback(false));
  }

  function isConfiguredAccount(entry: Record<string, unknown> | null | undefined) {
    return !!(entry && (
      entry.privateKey ||
      entry.privateKeyEnc ||
      entry.seedKey ||
      entry.seedKeyEnc ||
      entry.mnemonic ||
      entry.mnemonicEnc ||
      (entry.walletType === 'hardware' && entry.address && entry.publicKey) ||
      (entry.walletType === 'connect' && entry.address && entry.connectSessionTopic)
    ));
  }

  function getConfiguredAccountIds(accountsData: Record<string, Record<string, unknown> | null> = state.accounts || {}) {
    return Object.keys(accountsData).filter((id) => isConfiguredAccount(accountsData[id]));
  }

  function updateChangeAccountButton() {
    if (!elements.changeAccountBtn) return;
    const configuredIds = getConfiguredAccountIds();
    elements.changeAccountBtn.disabled = configuredIds.length <= 1;
    if (elements.newAccountBtn) {
      elements.newAccountBtn.disabled = !findNextEmptyAccountId();
    }
  }

  async function handleChangeAccount() {
    const configuredIds = getConfiguredAccountIds();
    if (configuredIds.length <= 1) return;

    const currentIndex = configuredIds.indexOf(state.activeAccountId);
    const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % configuredIds.length : 0;
    const targetId = configuredIds[nextIndex];
    const targetWallet = state.accounts![targetId];
    if (!targetWallet) return;

    state.activeAccountId = String(targetId);
    state.wallet = targetWallet;
    state.assetsPage = 0;
    state.historyPage = 0;
    state.recentMovementsPage = 0;

    resetAccountSpecificUi();

    await chrome.storage.local.set({
      [C.ACTIVE_ACCOUNT_KEY]: state.activeAccountId,
      [C.STORAGE_KEY]: targetWallet
    });

    showWalletSection();
    await refreshBalance();
  }

  // Wipe every piece of UI state that belongs to the previously active account
  // (form values, populated selects, success banners, mid-flight TX). Without
  // this, switching accounts leaves the previous account's data, recipients,
  // or pending broadcast confirmation visible — and the user could accidentally
  // sign a TX against the new account using inputs typed for the old one.
  function resetAccountSpecificUi() {
    // Clear any in-flight signed TX and the confirm modal.
    state.pendingSignedTx = null;
    confirmPreparing.abandon();
    elements.caTxConfirmModal?.classList.add('hidden');
    if (elements.caTxConfirmError) {
      elements.caTxConfirmError.textContent = '';
      elements.caTxConfirmError.classList.add('hidden');
    }

    // Portfolio: drop cached balances/movements so stale data isn't shown
    // until refreshBalance() repopulates them. Reset filter to "all".
    state.assets = [];
    state.recentMovements = [];
    state.assetsFilter = 'all';
    if (elements.assetsFilterBar) {
      elements.assetsFilterBar.querySelectorAll('.assets-filter-btn').forEach((b) => {
        b.classList.toggle('active', (b as HTMLElement).dataset.filter === 'all');
      });
    }
    if (elements.assetsList) elements.assetsList.innerHTML = '';

    // Default the portfolio tab back to "Portfolio" overview.
    switchPortfolioView('balance');

    // Send panel — wipe recipients, error, success banner, asset select.
    resetSendForm();
    const xnaBtn = elements.sendModeToggle?.querySelector('.asset-mode-btn[data-mode="xna"]') as HTMLElement | null;
    setSendMode(xnaBtn?.dataset.mode || 'xna');
    if (elements.sendAssetSelect) elements.sendAssetSelect.innerHTML = '<option value="">-- Select asset --</option>';

    // Asset card — return to CREATE mode + ROOT type.
    state.createAssetType = 'ROOT';
    state.configAssetType = 'TAG';
    updateCardMode('CREATE');
    updateCreateAssetUI();
    updateConfigureAssetUI();
    updateDepinTabVisibility();

    // Create-asset form fields and populated selects (parent owner tokens,
    // restricted-base options, verifier tags) are all wallet-scoped.
    if (elements.caAssetName) elements.caAssetName.value = '';
    if (elements.caSubName) elements.caSubName.value = '';
    if (elements.caTag) elements.caTag.value = '';
    if (elements.caQuantity) elements.caQuantity.value = '';
    if (elements.caIpfsHash) elements.caIpfsHash.value = '';
    if (elements.caVerifier) elements.caVerifier.value = '';
    if (elements.caReissuable) elements.caReissuable.checked = true;
    if (elements.caParentSelect) elements.caParentSelect.innerHTML = '<option value="">-- Select asset --</option>';
    if (elements.caRestrictedBaseSelect) elements.caRestrictedBaseSelect.innerHTML = '<option value="">-- Select root asset --</option>';
    if (elements.caVerifierSelect) elements.caVerifierSelect.innerHTML = '<option value="">-- Select qualifier tag --</option>';
    if (elements.caParentSelectHint) elements.caParentSelectHint.textContent = 'Loading your owner tokens…';
    if (elements.caRestrictedBaseHint) elements.caRestrictedBaseHint.textContent = 'Select the root asset you control to issue its restricted version.';
    if (elements.caVerifierHint) elements.caVerifierHint.textContent = 'Load qualifier tags linked to this account to build the verifier expression.';
    renderVerifierPreview();
    if (elements.caError) { elements.caError.textContent = ''; elements.caError.classList.add('hidden'); }
    if (elements.caResult) elements.caResult.classList.add('hidden');
    if (elements.caCreateBtn) {
      elements.caCreateBtn.classList.remove('hidden');
      elements.caCreateBtn.disabled = false;
      elements.caCreateBtn.textContent = 'Create Asset';
    }

    // Configure-asset form fields.
    if (elements.cfAddresses) elements.cfAddresses.value = '';
    if (elements.cfQuantity) elements.cfQuantity.value = '';
    if (elements.cfNewVerifier) elements.cfNewVerifier.value = '';
    if (elements.cfNewIpfs) elements.cfNewIpfs.value = '';
    if (elements.cfGlobal) elements.cfGlobal.checked = false;
    if (elements.cfChangeVerifier) elements.cfChangeVerifier.checked = false;
    if (elements.cfReissuable) elements.cfReissuable.checked = true;
    if (elements.cfOwnerTokenSelect) elements.cfOwnerTokenSelect.innerHTML = '<option value="">-- Select asset --</option>';
    if (elements.cfOwnerTokenHint) elements.cfOwnerTokenHint.textContent = 'Select a type above then click Refresh';
    if (elements.cfError) { elements.cfError.textContent = ''; elements.cfError.classList.add('hidden'); }
    if (elements.cfApplyBtn) {
      elements.cfApplyBtn.classList.remove('hidden');
      elements.cfApplyBtn.disabled = false;
    }
  }

  function findNextEmptyAccountId() {
    for (let i = 1; i <= C.MAX_ACCOUNTS; i++) {
      const id = String(i);
      if (!isConfiguredAccount(state.accounts![id])) return id;
    }
    return null;
  }

  async function handleCreateNewAccount() {
    const nextId = findNextEmptyAccountId();
    if (!nextId) return;
    window.location.href = chrome.runtime.getURL('onboarding/welcome.html?mode=new-account&id=' + nextId);
  }

  function showCopyAddressFeedback(success: boolean) {
    if (!elements.copyAddressBtn) return;
    if (copyAddressFeedbackTimeout) {
      clearTimeout(copyAddressFeedbackTimeout);
      copyAddressFeedbackTimeout = null;
    }

    elements.copyAddressBtn.classList.toggle('is-success', success);
    elements.copyAddressBtn.querySelector('.copy-btn-label')!.textContent = success ? 'Copied' : 'Failed';

    copyAddressFeedbackTimeout = setTimeout(() => {
      elements.copyAddressBtn.classList.remove('is-success');
      elements.copyAddressBtn.querySelector('.copy-btn-label')!.textContent = 'Copy';
      copyAddressFeedbackTimeout = null;
    }, 1400);
  }

  // ── Storage ────────────────────────────────────────────────────────────────

  async function loadState() {
    // Before reading accounts: stored PQ addresses move to the neurai-key 5
    // formats (shared/migrations.ts). Idempotent and PIN-free.
    await runWalletMigrations({ accounts: C.ACCOUNTS_KEY, activeWallet: C.STORAGE_KEY })
      .catch((error) => console.warn('[migrations] stored wallet migration failed', error));
    const result = await chrome.storage.local.get(
      [C.STORAGE_KEY, C.ACCOUNTS_KEY, C.ACTIVE_ACCOUNT_KEY, C.SETTINGS_KEY, C.UNLOCK_UNTIL_KEY]
    );
    state.accounts = (result[C.ACCOUNTS_KEY] as Record<string, Record<string, unknown> | null>) || null;
    state.activeAccountId = String(result[C.ACTIVE_ACCOUNT_KEY] || '1');
    const activeWallet = state.accounts && state.accounts[state.activeAccountId]
      ? state.accounts[state.activeAccountId]
      : null;
    state.wallet = activeWallet || (result[C.STORAGE_KEY] as Record<string, unknown>) || null;
    state.settings = { ...C.DEFAULT_SETTINGS, ...(result[C.SETTINGS_KEY] || {}) };
    state.unlockUntil = Number(result[C.UNLOCK_UNTIL_KEY] || 0);
  }

  async function loadSessionPinState() {
    if (!chrome.storage?.session) return;
    const result = await chrome.storage.session.get(C.SESSION_PIN_KEY);
    state.sessionPin = state.unlockUntil > Date.now()
      ? String(result[C.SESSION_PIN_KEY] || '')
      : '';
  }

  async function tryRestoreSessionPin(): Promise<boolean> {
    if (!state.settings?.pinHash) return false;
    if (state.sessionPin) return true;
    if (state.unlockUntil <= Date.now()) return false;

    let recoveredPin = '';

    if (chrome.storage?.session) {
      try {
        const result = await chrome.storage.session.get(C.SESSION_PIN_KEY);
        recoveredPin = String(result[C.SESSION_PIN_KEY] || '');
      } catch (_) { }
    }

    if (!recoveredPin) {
      try {
        const response = await chrome.runtime.sendMessage({ type: C.MSG.GET_SESSION_PIN });
        recoveredPin = String((response && response.pin) || '');
      } catch (_) { }
    }

    if (!recoveredPin) return false;

    try {
      const recoveredHash = await NEURAI_UTILS.hashText(recoveredPin);
      if (recoveredHash !== state.settings.pinHash) return false;
      state.sessionPin = recoveredPin;
      if (chrome.storage?.session) {
        await chrome.storage.session.set({ [C.SESSION_PIN_KEY]: recoveredPin });
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function persistSessionPin(pin: string) {
    state.sessionPin = pin || '';
    if (chrome.storage?.session) {
      if (state.sessionPin) {
        await chrome.storage.session.set({ [C.SESSION_PIN_KEY]: state.sessionPin });
      } else {
        await chrome.storage.session.remove(C.SESSION_PIN_KEY);
      }
    }
    try {
      await chrome.runtime.sendMessage({
        type: state.sessionPin ? C.MSG.SET_SESSION_PIN : C.MSG.CLEAR_SESSION_PIN,
        pin: state.sessionPin
      });
    } catch (_) { }
  }

  function hasActiveWallet() {
    return !!(state.wallet && state.wallet.address);
  }

  function isAddonLocked() {
    if (!hasActiveWallet()) return false;
    if (!state.settings?.pinHash) return false;
    const unlockExpired = state.unlockUntil <= Date.now();
    const missingSessionPin = !state.sessionPin;
    const locked = unlockExpired || missingSessionPin;

    if (unlockExpired && state.unlockUntil !== 0) {
      state.unlockUntil = 0;
      chrome.storage.local.set({ [C.UNLOCK_UNTIL_KEY]: 0 }, () => { });
    }

    if (locked) {
      state.sessionPin = '';
    }

    return locked;
  }

  function openUnlockModal() {
    if (!state.settings?.pinHash || !hasActiveWallet()) return;
    if (!elements.unlockModal.classList.contains('hidden')) return;
    if (elements.setupSection) elements.setupSection.classList.add('hidden');
    elements.mnemonicSection.classList.add('hidden');
    elements.walletSection.classList.add('hidden');
    showUnlockMainView();
    elements.unlockError.textContent = '';
    elements.unlockPinInput.value = '';
    elements.unlockModal.classList.remove('hidden');
    elements.unlockPinInput.focus();
  }

  function closeUnlockModal() {
    if (isAddonLocked()) return;
    elements.unlockModal.classList.add('hidden');
  }

  function showUnlockMainView() {
    elements.unlockPrimaryView.classList.remove('hidden');
    elements.unlockResetView.classList.add('hidden');
    elements.unlockError.textContent = '';
    elements.unlockPinInput.value = '';
    elements.unlockResetInput.value = '';
    elements.unlockResetMessage.textContent = '';
  }

  function openUnlockResetView() {
    elements.unlockPrimaryView.classList.add('hidden');
    elements.unlockResetView.classList.remove('hidden');
    elements.unlockResetInput.value = '';
    elements.unlockResetMessage.textContent = '';
    elements.unlockResetInput.focus();
  }

  async function handleResetAddonDataAndClose() {
    if ((elements.unlockResetInput.value || '').trim() !== 'RESET') {
      elements.unlockResetMessage.textContent = 'Incorrect word. Please type RESET to confirm account restore.';
      return;
    }

    try {
      await resetAddonData();
      closeUnlockModal();
      showSetupSection();
    } catch (error) {
      elements.unlockResetMessage.textContent = (error as Error).message || 'Unable to reset addon data.';
    }
  }

  /**
   * End every Neurai Connect session on the relay (best effort, bounded) and
   * drop their records, so NeuraiWallet does not keep listing them.
   */
  async function forgetConnectSessions() {
    try {
      const disconnectAll = (async () => {
        const client = await getConnectClient(C.RELAY_URL, C.CONNECT_STORAGE_PREFIX);
        await Promise.all(client.sessions().map((session) => client.disconnect(session.topic).catch(() => { })));
      })();
      await Promise.race([disconnectAll, new Promise((resolve) => setTimeout(resolve, 3000))]);
    } catch (_) { /* the records are dropped anyway */ }
    await closeConnectClient();
    await clearConnectStorage(C.CONNECT_STORAGE_PREFIX);
  }

  async function resetAddonData() {
    await forgetConnectSessions();
    state.accounts = createDefaultAccounts();
    state.activeAccountId = '1';
    state.wallet = null;
    state.settings = { ...C.DEFAULT_SETTINGS, pinHash: '' };
    state.unlockUntil = 0;
    await persistSessionPin('');

    await chrome.storage.local.set({
      [C.ACCOUNTS_KEY]: state.accounts,
      [C.ACTIVE_ACCOUNT_KEY]: state.activeAccountId,
      [C.STORAGE_KEY]: null,
      [C.SETTINGS_KEY]: state.settings,
      [C.UNLOCK_UNTIL_KEY]: 0
    });
  }

  function createDefaultAccounts() {
    const accounts: Record<string, null> = {};
    for (let i = 1; i <= C.MAX_ACCOUNTS; i++) accounts[String(i)] = null;
    return accounts;
  }

  async function unlockForConfiguredTimeout() {
    const minutes = NEURAI_UTILS.normalizeLockTimeoutMinutes(state.settings?.lockTimeoutMinutes);
    state.unlockUntil = Date.now() + minutes * 60 * 1000;
    await chrome.storage.local.set({ [C.UNLOCK_UNTIL_KEY]: state.unlockUntil });
  }

  function touchUnlockSession(force = false) {
    if (!state.settings?.pinHash || !hasActiveWallet()) return;
    if (isAddonLocked()) return;
    const now = Date.now();
    if (!force && now - state.lastUnlockTouchAt < 5000) return;
    state.lastUnlockTouchAt = now;
    unlockForConfiguredTimeout().catch(() => { });
  }

  function startLockWatch() {
    stopLockWatch();
    state.lockWatchInterval = setInterval(async () => {
      if (!state.settings?.pinHash || !hasActiveWallet()) return;
      if (!state.sessionPin && state.unlockUntil > Date.now()) {
        const restored = await tryRestoreSessionPin();
        if (restored) return;
      }
      if (isAddonLocked() && elements.unlockModal.classList.contains('hidden')) openUnlockModal();
    }, 1000);
  }

  function stopLockWatch() {
    if (!state.lockWatchInterval) return;
    clearInterval(state.lockWatchInterval);
    state.lockWatchInterval = null;
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    if (!hasActiveWallet()) return;
    state.autoRefreshInterval = setInterval(() => {
      if (document.hidden || isAddonLocked() || !hasActiveWallet()) return;
      refreshBalance().catch(() => { });
    }, 15000);
  }

  function stopAutoRefresh() {
    if (!state.autoRefreshInterval) return;
    clearInterval(state.autoRefreshInterval);
    state.autoRefreshInterval = null;
  }

  async function handleUnlock() {
    const entered = (elements.unlockPinInput.value || '').trim();
    if (!entered) {
      elements.unlockError.textContent = 'PIN is required.';
      return;
    }
    const hash = await NEURAI_UTILS.hashText(entered);
    if (hash !== state.settings.pinHash) {
      elements.unlockError.textContent = 'Invalid PIN.';
      return;
    }
    await persistSessionPin(entered);
    await unlockForConfiguredTimeout();
    state.lastUnlockTouchAt = Date.now();
    closeUnlockModal();
    if (hasActiveWallet()) {
      showWalletSection();
      await refreshBalance();
    } else {
      showSetupSection();
    }
  }

  async function persistWallet(walletData: Record<string, unknown>) {
    // Update state
    state.wallet = walletData;
    if (!state.accounts || typeof state.accounts !== 'object') {
      state.accounts = {} as Record<string, Record<string, unknown> | null>;
    }
    state.accounts[state.activeAccountId] = walletData;

    await chrome.storage.local.set({
      [C.ACCOUNTS_KEY]: state.accounts,
      [C.ACTIVE_ACCOUNT_KEY]: state.activeAccountId,
      [C.STORAGE_KEY]: walletData
    });
  }

  function getActiveWalletData() {
    return (state.accounts && state.accounts[state.activeAccountId]) || state.wallet || null;
  }

  function hasAccountSecret(entry: Record<string, unknown> | null | undefined) {
    return !!(entry && (
      entry.privateKey ||
      entry.privateKeyEnc ||
      entry.seedKey ||
      entry.seedKeyEnc ||
      entry.mnemonic ||
      entry.mnemonicEnc ||
      entry.passphrase ||
      entry.passphraseEnc
    ));
  }

  function buildAccountsForStorage() {
    const stored = createDefaultAccounts() as Record<string, Record<string, unknown> | null>;
    for (let i = 1; i <= C.MAX_ACCOUNTS; i++) {
      const id = String(i);
      const entry = state.accounts?.[id];
      if (!isConfiguredAccount(entry)) continue;
      stored[id] = {
        privateKey: (!state.settings?.pinHash && entry!.privateKey) ? entry!.privateKey : null,
        privateKeyEnc: entry!.privateKeyEnc || null,
        seedKey: (!state.settings?.pinHash && entry!.seedKey) ? entry!.seedKey : null,
        seedKeyEnc: entry!.seedKeyEnc || null,
        mnemonic: (!state.settings?.pinHash && entry!.mnemonic) ? entry!.mnemonic : null,
        mnemonicEnc: entry!.mnemonicEnc || null,
        passphrase: (!state.settings?.pinHash && entry!.passphrase) ? entry!.passphrase : null,
        passphraseEnc: entry!.passphraseEnc || null,
        address: entry!.address || null,
        publicKey: entry!.publicKey || null,
        walletType: entry!.walletType || 'software',
        hardwareDeviceName: entry!.hardwareDeviceName || null,
        hardwareDeviceNetwork: entry!.hardwareDeviceNetwork || null,
        hardwareFirmwareVersion: entry!.hardwareFirmwareVersion || null,
        hardwareDerivationPath: entry!.hardwareDerivationPath || null,
        hardwareMasterFingerprint: entry!.hardwareMasterFingerprint || null,
        connectSessionTopic: entry!.connectSessionTopic || null,
        connectChainId: entry!.connectChainId || null,
        connectPeerName: entry!.connectPeerName || null,
        connectMethods: Array.isArray(entry!.connectMethods) ? entry!.connectMethods : null,
        connectXpub: entry!.connectXpub || null,
        connectAddresses: entry!.connectAddresses || null,
        network: entry!.network || 'xna',
        history: Array.isArray(entry!.history) ? entry!.history : []
      };
    }
    return stored;
  }

  async function saveAccountsData(pinOverride = '') {
    if (state.settings?.pinHash) {
      await ensureAccountsEncryptedWithPin(pinOverride || state.sessionPin || '');
    }
    const storedAccounts = buildAccountsForStorage();
    const activeWallet = storedAccounts[state.activeAccountId] || null;
    state.accounts = storedAccounts;
    state.wallet = activeWallet;
    await chrome.storage.local.set({
      [C.ACCOUNTS_KEY]: storedAccounts,
      [C.ACTIVE_ACCOUNT_KEY]: state.activeAccountId,
      [C.STORAGE_KEY]: activeWallet
    });
  }

  async function ensureAccountsEncryptedWithPin(pin: string) {
    for (let i = 1; i <= C.MAX_ACCOUNTS; i++) {
      const id = String(i);
      const entry = state.accounts?.[id];
      if (!hasAccountSecret(entry)) continue;

      let plain = entry!.privateKey as string || null;
      if (plain) {
        if (!pin) throw new Error('PIN is required to encrypt wallet keys');
        entry!.privateKeyEnc = await NEURAI_UTILS.encryptTextWithPin(plain, pin);
        if (id !== state.activeAccountId) entry!.privateKey = null;
      }

      let plainSeedKey = entry!.seedKey as string || null;
      if (plainSeedKey) {
        if (!pin) throw new Error('PIN is required to encrypt wallet keys');
        entry!.seedKeyEnc = await NEURAI_UTILS.encryptTextWithPin(plainSeedKey, pin);
        if (id !== state.activeAccountId) entry!.seedKey = null;
      }

      let plainMnemonic = entry!.mnemonic as string || null;
      if (plainMnemonic) {
        if (!pin) throw new Error('PIN is required to encrypt wallet keys');
        entry!.mnemonicEnc = await NEURAI_UTILS.encryptTextWithPin(plainMnemonic, pin);
        if (id !== state.activeAccountId) entry!.mnemonic = null;
      }

      let plainPassphrase = entry!.passphrase as string || null;
      if (plainPassphrase) {
        if (!pin) throw new Error('PIN is required to encrypt wallet keys');
        entry!.passphraseEnc = await NEURAI_UTILS.encryptTextWithPin(plainPassphrase, pin);
        if (id !== state.activeAccountId) entry!.passphrase = null;
      }
    }
  }

  async function reencryptAllWalletKeys(oldPin: string | null, newPin: string) {
    for (let i = 1; i <= C.MAX_ACCOUNTS; i++) {
      const id = String(i);
      const entry = state.accounts?.[id];
      if (!hasAccountSecret(entry)) continue;

      let plain = entry!.privateKey as string || null;
      if (!plain && entry!.privateKeyEnc && oldPin) {
        plain = await NEURAI_UTILS.decryptTextWithPin(entry!.privateKeyEnc as EncryptedSecret, oldPin);
      }
      if (plain) {
        entry!.privateKeyEnc = await NEURAI_UTILS.encryptTextWithPin(plain, newPin);
        if (id !== state.activeAccountId) entry!.privateKey = null;
      }

      let seedKey = entry!.seedKey as string || null;
      if (!seedKey && entry!.seedKeyEnc && oldPin) {
        seedKey = await NEURAI_UTILS.decryptTextWithPin(entry!.seedKeyEnc as EncryptedSecret, oldPin);
      }
      if (seedKey) {
        entry!.seedKeyEnc = await NEURAI_UTILS.encryptTextWithPin(seedKey, newPin);
        if (id !== state.activeAccountId) entry!.seedKey = null;
      }

      let mnemonic = entry!.mnemonic as string || null;
      if (!mnemonic && entry!.mnemonicEnc && oldPin) {
        mnemonic = await NEURAI_UTILS.decryptTextWithPin(entry!.mnemonicEnc as EncryptedSecret, oldPin);
      }
      if (mnemonic) {
        entry!.mnemonicEnc = await NEURAI_UTILS.encryptTextWithPin(mnemonic, newPin);
        if (id !== state.activeAccountId) entry!.mnemonic = null;
      }

      let passphrase = entry!.passphrase as string || null;
      if (!passphrase && entry!.passphraseEnc && oldPin) {
        passphrase = await NEURAI_UTILS.decryptTextWithPin(entry!.passphraseEnc as EncryptedSecret, oldPin);
      }
      if (passphrase) {
        entry!.passphraseEnc = await NEURAI_UTILS.encryptTextWithPin(passphrase, newPin);
        if (id !== state.activeAccountId) entry!.passphrase = null;
      }
    }
  }

  async function saveSettings() {
    await chrome.storage.local.set({ [C.SETTINGS_KEY]: state.settings });
  }

  async function notifySettingsUpdated() {
    try {
      await chrome.runtime.sendMessage({ type: C.MSG.SETTINGS_UPDATED });
    } catch (_) { }
  }

  function normalizeOptionalUrl(value: string) {
    const trimmed = String(value || '').trim();
    if (!trimmed) return '';
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') return parsed.toString();
    const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol === 'http:' && isLocalhost) return parsed.toString();
    throw new Error('RPC URL must use https:// (http:// only allowed for localhost/127.0.0.1)');
  }

  function normalizeOptionalExplorerUrl(value: string) {
    // Explorer URLs may contain a literal `{txid}` placeholder that `new URL()`
    // happily accepts but URL-encodes to `%7Btxid%7D`. We preserve the raw
    // template by swapping in a dummy host before validating and putting the
    // placeholder back afterwards.
    const trimmed = String(value || '').trim();
    if (!trimmed) return '';
    const hadPlaceholder = trimmed.includes('{txid}');
    const probe = hadPlaceholder ? trimmed.replace('{txid}', 'SENTINEL_TXID_0000') : trimmed;
    const parsed = new URL(probe);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Explorer URL must use https:// or http://');
    }
    const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol === 'http:' && !isLocalhost) {
      throw new Error('Explorer URL must use https:// (http:// only allowed for localhost/127.0.0.1)');
    }
    return trimmed;
  }

  function toOriginPattern(url: string) {
    if (!url) return null;
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/*`;
  }

  async function ensureRpcPermissions(settings: WalletSettings) {
    if (!chrome.permissions) return;
    const origins = [settings.rpcMainnet, settings.rpcTestnet]
      .filter(Boolean)
      .map(toOriginPattern)
      .filter((value, index, all) => !!value && all.indexOf(value) === index) as string[];

    if (!origins.length) return;

    const hasPermission = await new Promise<boolean>((resolve) => {
      chrome.permissions.contains({ origins }, resolve);
    });
    if (hasPermission) return;

    const granted = await new Promise<boolean>((resolve) => {
      chrome.permissions.request({ origins }, resolve);
    });
    if (!granted) throw new Error('Permission denied for custom RPC host');
  }

  // ── HW connection status monitoring ──────────────────────────────────────

  function startHwStatusMonitor() {
    stopHwStatusMonitor();
    updateHwConnectionUI();
    hwStatusInterval = setInterval(updateHwConnectionUI, 2000);
  }

  function stopHwStatusMonitor() {
    if (hwStatusInterval) {
      clearInterval(hwStatusInterval);
      hwStatusInterval = null;
    }
    if (elements.hardwareCard) {
      elements.hardwareCard.classList.add('hidden');
      elements.hardwareCard.classList.remove('hardware-card--connected', 'hardware-card--disconnected');
    }
  }

  function updateHwConnectionUI() {
    const wallet = state.wallet || {};
    if (wallet.walletType !== 'hardware') {
      if (elements.hardwareCard) elements.hardwareCard.classList.add('hidden');
      return;
    }

    if (elements.hardwareCard) elements.hardwareCard.classList.remove('hidden');
    const isConnected = !!(hwDevice && hwDevice.connected);

    // Detect a device/account mismatch: the connected ESP32 holds an address
    // (B) that differs from the active account's stored address (A). The
    // background signing guard (hwSignerMismatchError) is the safety net at
    // sign time; this surfaces the problem proactively in the card so the user
    // doesn't discover it only after approving a signature.
    const deviceAddr = (hwDevice && hwDevice.info && hwDevice.info.address) || null;
    const acctAddr = (wallet.address as string) || null;
    const mismatch = !!(isConnected && deviceAddr && acctAddr &&
      deviceAddr.toLowerCase() !== acctAddr.toLowerCase());

    const successColor = 'var(--success, #10b981)';
    const dangerColor = 'var(--danger, #ef4444)';
    const warningColor = 'var(--warning, #f59e0b)';
    const shortAddr = (a: string) => (a.length > 16 ? a.slice(0, 8) + '…' + a.slice(-6) : a);
    const mismatchDetail = mismatch
      ? `Device holds ${deviceAddr}, but the active account is ${acctAddr}`
      : '';

    const hwBadge = signerBadge('hardware', { hwConnected: isConnected && !mismatch });
    paintSignerBadge(mismatch && hwBadge ? { ...hwBadge, title: `Neurai HW · ${mismatchDetail}` } : hwBadge);

    if (elements.hwStatusDot) {
      elements.hwStatusDot.style.background = mismatch ? warningColor : (isConnected ? successColor : dangerColor);
      elements.hwStatusDot.title = mismatch ? mismatchDetail : (isConnected ? 'Connected' : 'Disconnected');
    }
    if (elements.hwStatusText) {
      elements.hwStatusText.textContent = mismatch ? 'Device mismatch' : (isConnected ? 'Connected' : 'Disconnected');
      elements.hwStatusText.style.color = mismatch ? warningColor : (isConnected ? successColor : dangerColor);
    }
    if (elements.hwReconnectBtn) {
      // Show Reconnect when disconnected OR mismatched (so the user can pick the
      // right device); hide it only when connected to the correct device.
      elements.hwReconnectBtn.classList.toggle('hidden', isConnected && !mismatch);
    }
    if (elements.hardwareCard) {
      elements.hardwareCard.classList.toggle('hardware-card--connected', isConnected && !mismatch);
      elements.hardwareCard.classList.toggle('hardware-card--disconnected', !isConnected);
    }
    if (elements.statusValue) {
      if (mismatch) {
        elements.statusValue.textContent = `Device ${shortAddr(deviceAddr as string)} ≠ account ${shortAddr(acctAddr as string)}`;
        elements.statusValue.title = mismatchDetail;
      } else {
        elements.statusValue.textContent = isConnected ? 'HW Connected' : 'HW Disconnected';
        elements.statusValue.title = '';
      }
    }
  }

  async function handleHwReconnect() {
    if (!elements.hwReconnectBtn) return;
    elements.hwReconnectBtn.disabled = true;
    elements.hwReconnectBtn.textContent = 'Connecting...';
    try {
      await reconnectHwDevice();
      alert('Hardware wallet reconnected');
    } catch (err) {
      if (!isSerialPortSelectionCancelled(err as Error)) {
        alert('Reconnection failed: ' + (err as Error).message);
      }
    } finally {
      elements.hwReconnectBtn.disabled = false;
      elements.hwReconnectBtn.textContent = 'Reconnect';
      updateHwConnectionUI();
    }
  }

  async function reconnectHwDevice() {
    if (hwDevice) {
      try { await hwDevice.disconnect(); } catch (_) { }
      hwDevice = null;
    }
    const device = new NeuraiSignESP32.NeuraiESP32();
    await device.connect();
    await device.getInfo();
    hwDevice = device;
  }

  async function requestHardwareWalletAddress() {
    if (hwDevice) {
      try { await hwDevice.disconnect(); } catch (_) { }
      hwDevice = null;
    }

    const device = new NeuraiSignESP32.NeuraiESP32();
    await device.connect();
    // `info` already carries address/pubkey/path; we avoid getAddress() so the
    // import doesn't block on the device's "Export address" confirmation.
    const info = await device.getInfo();

    // Keep the device connected for future signing requests
    hwDevice = device;

    return {
      deviceName: info.device || 'NeuraiHW',
      deviceNetwork: info.network || null,
      firmwareVersion: info.version || null,
      address: info.address,
      publicKey: info.pubkey,
      derivationPath: info.path || null,
      masterFingerprint: info.master_fingerprint || null
    };
  }

  function isSerialPortSelectionCancelled(error: Error) {
    return NEURAI_UTILS.isSerialPortSelectionCancelled(error);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[C.UNLOCK_UNTIL_KEY]) {
      state.unlockUntil = Number(changes[C.UNLOCK_UNTIL_KEY].newValue || 0);
    }
    // The signing window can move a Neurai Connect account to a new session
    // or turn its transactions off (the wallet answered signPsbt with 4200).
    if (changes[C.ACCOUNTS_KEY] && isConnectAccount()) {
      loadState().then(() => {
        updateTransactionTabsVisibility();
        updateDepinTabVisibility();
        renderConnectCard();
        renderSignerBadge();
      }).catch(() => { });
    }
  });

  // ── HW signing requests from background ─────────────────────────────────

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === C.MSG.SETTINGS_SYNCED) {
      loadState().then(() => {
        NEURAI_UTILS.applyTheme(state.settings);
        if (hasActiveWallet() && !isAddonLocked()) refreshBalance().catch(() => { });
      });
    }
    if (message.type === 'HW_CONNECTION_STATUS_PAGE') {
      sendResponse({
        success: true,
        connected: !!(hwDevice && hwDevice.connected),
        source: 'expanded'
      });
      return true;
    }
    if (message.type === C.MSG.HW_SIGN_MESSAGE) {
      if (!hwDevice || !hwDevice.connected) return false;
      handleHwSignMessage(message).then(sendResponse);
      return true;
    }
    if (message.type === C.MSG.HW_SIGN_RAW_TX) {
      if (!hwDevice || !hwDevice.connected) return false;
      handleHwSignRawTx(message).then(sendResponse);
      return true;
    }
  });

  async function handleHwSignMessage(message: Record<string, unknown>) {
    if (!hwDevice || !hwDevice.connected) {
      return { error: 'Hardware wallet is not connected. Click Reconnect in the addon.' };
    }
    try {
      const result = await hwDevice.signMessage(message.message as string);
      return { success: true, signature: result.signature, address: result.address };
    } catch (err) {
      updateHwConnectionUI();
      return { error: 'HW sign failed: ' + (err as Error).message };
    }
  }

  async function handleHwSignRawTx(message: Record<string, unknown>) {
    if (!hwDevice || !hwDevice.connected) {
      return { error: 'Hardware wallet is not connected. Click Reconnect in the addon.' };
    }
    try {
      const wallet = state.wallet || {};
      const network = wallet.network as string || 'xna';
      const rpcUrl = rpcUrlFor(network);
      const metadata = await ensureHardwareSigningMetadata(message);
      const publicKey = metadata.publicKey;
      const derivationPath = metadata.derivationPath;
      const masterFingerprint = metadata.masterFingerprint;

      if (!publicKey || !derivationPath || !masterFingerprint) {
        return { error: 'Hardware wallet metadata is incomplete. Reconnect the hardware wallet from the full wallet view.' };
      }

      const utxos = message.utxos as unknown[] || [];
      const txInputs = parseRawTransactionInputs(message.txHex as string);
      const enrichedUtxos = await fetchRawTxForUtxos(txInputs, rpcUrl);

      // PQ (AuthScript / ML-DSA-44) wallets cannot be represented in a PSBT.
      // Sign the raw transaction directly via the device's `sign_tx` action.
      if (isPQNetwork(network)) {
        const feeSatsPq = calculateRawTransactionFeeSats(message.txHex as string, enrichedUtxos);
        const pqDisplay = feeSatsPq !== null
          ? { feeAmount: formatSatoshisToXna(feeSatsPq), baseCurrency: 'XNA' }
          : undefined;
        const hintList = utxos as Array<Record<string, unknown>>;
        const pqInputs = enrichedUtxos.map((utxo, index) => {
          const prevout = utxo.rawTxHex ? parseRawTransactionOutputs(utxo.rawTxHex)[Number(utxo.vout)] : undefined;
          // Covenant CANCEL inputs carry a `bareScriptHint` from the swap backend.
          // Forward the covenant script so the device produces the NOAUTH
          // covenant-cancel witness (it derives the OP_TXHASH selector itself).
          const hinted = hintList.find(c =>
            String(c.txid).toLowerCase() === String(utxo.txid).toLowerCase() &&
            Number(c.vout) === Number(utxo.vout)
          ) ?? hintList[index];
          const hint = hinted?.bareScriptHint as { kind?: string; covenantScriptHex?: string } | undefined;
          const covenant = hint && hint.kind === 'covenant-cancel-pq' && hint.covenantScriptHex
            ? { script: hint.covenantScriptHex }
            : undefined;
          return {
            index,
            amount: prevout ? Number(prevout.value) : 0,
            ...(prevout ? { script_pub_key: prevout.scriptHex } : {}),
            ...(covenant ? { covenant } : {})
          };
        });
        const pqResult = await hwDevice.signPqRawTransaction({
          txHex: message.txHex as string,
          inputs: pqInputs,
          display: pqDisplay
        });
        return { success: true, signedTxHex: pqResult.txHex, complete: true };
      }

      const networkType = NEURAI_UTILS.toEsp32NetworkType(network);
      const sighashType = parseSighashType(message.sighashType as string);
      const psbtBase64 = NeuraiSignESP32.buildPSBTFromRawTransaction({
        network: networkType,
        rawUnsignedTransaction: message.txHex as string,
        inputs: enrichedUtxos.map((utxo) => {
          const signerUtxo = (utxos as Array<Record<string, unknown>>).find(
            (candidate) => candidate.txid === utxo.txid && Number(candidate.vout) === Number(utxo.vout)
          );
          return {
            txid: utxo.txid,
            vout: utxo.vout,
            sequence: utxo.sequence,
            rawTxHex: utxo.rawTxHex ?? undefined,
            ...(signerUtxo ? {
              masterFingerprint,
              derivationPath,
              pubkey: publicKey,
              sighashType
            } : {})
          };
        })
      });
      const feeSats = calculateRawTransactionFeeSats(message.txHex as string, enrichedUtxos);
      const signingDisplay = feeSats !== null
        ? { feeAmount: formatSatoshisToXna(feeSats), baseCurrency: 'XNA' }
        : undefined;
      await checkPayoutFirmware(hwDevice, enrichedUtxos);
      const signResult = await hwDevice.signPsbt(psbtBase64, signingDisplay);
      const finalized = NeuraiSignESP32.finalizeSignedPSBT(psbtBase64, signResult.psbt, networkType);
      return { success: true, signedTxHex: finalized.txHex, complete: true };
    } catch (err) {
      updateHwConnectionUI();
      return { error: 'HW sign failed: ' + (err as Error).message };
    }
  }

  async function ensureHardwareSigningMetadata(message: Record<string, unknown>) {
    const wallet = state.wallet || {};
    let publicKey = message.publicKey as string || wallet.publicKey as string || null;
    let derivationPath = message.derivationPath as string || wallet.hardwareDerivationPath as string || null;
    let masterFingerprint = message.masterFingerprint as string || wallet.hardwareMasterFingerprint as string || null;

    const needsInfo = !masterFingerprint;
    const needsAddress = !publicKey || !derivationPath;

    // `info` already carries master_fingerprint/pubkey/path, so we fill missing
    // metadata from it instead of getAddress() (which would block on an on-device
    // confirmation just to reconnect a wallet).
    if (needsInfo || needsAddress) {
      const info = hwDevice!.info || await hwDevice!.getInfo();
      masterFingerprint = info?.master_fingerprint || masterFingerprint;
      publicKey = info?.pubkey || publicKey;
      derivationPath = info?.path || derivationPath;
    }

    if (publicKey && derivationPath && masterFingerprint && (
      wallet.publicKey !== publicKey ||
      wallet.hardwareDerivationPath !== derivationPath ||
      wallet.hardwareMasterFingerprint !== masterFingerprint
    )) {
      const nextWallet = {
        ...wallet,
        publicKey,
        hardwareDerivationPath: derivationPath,
        hardwareMasterFingerprint: masterFingerprint
      };
      await persistWallet(nextWallet);
    }

    return { publicKey, derivationPath, masterFingerprint };
  }

  async function fetchRawTxForUtxos(utxos: Array<{ txid: string; vout: number; sequence: number }>, rpcUrl: string) {
    const txids = [...new Set(utxos.map(u => u.txid).filter(Boolean))];
    const rawTxMap: Record<string, string> = {};
    // Prevouts read from another chain would be signed as if they were ours.
    await assertChainOf(rpcUrl, (state.wallet?.network as string) || 'xna');

    // One getrawtransaction per distinct input, to recover the prevouts the
    // signer needs. These do not depend on each other, so they run together:
    // fetched one after another they dominated the wait before the
    // confirmation modal — a transaction funded by eight UTXOs paid eight
    // round trips to the node in sequence.
    //
    // Concurrency is capped rather than unbounded: a wallet with many small
    // UTXOs would otherwise open dozens of simultaneous requests against a
    // public RPC proxy, which is a good way to get rate-limited.
    const MAX_CONCURRENT_FETCHES = 6;

    async function fetchOne(txid: string): Promise<void> {
      try {
        noteTimingRpc('getrawtransaction');
        const resp = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '1.0', id: 'hw-rawtx', method: 'getrawtransaction', params: [txid, 0] })
        });
        const data = await resp.json() as { result?: string };
        if (data.result) rawTxMap[txid] = data.result;
      } catch (_) { }
    }

    for (let i = 0; i < txids.length; i += MAX_CONCURRENT_FETCHES) {
      await Promise.all(txids.slice(i, i + MAX_CONCURRENT_FETCHES).map(fetchOne));
    }
    return utxos.map(u => ({
      txid: u.txid, vout: u.vout,
      sequence: u.sequence,
      value: Math.round(((u as unknown as Record<string, unknown>).amount as number || 0) * 1e8),
      rawTxHex: rawTxMap[u.txid] || null
    }));
  }

  function calculateRawTransactionFeeSats(txHex: string, enrichedUtxos: Array<{ txid: string; vout: number; rawTxHex: string | null }>) {
    try {
      const inputTotal = (enrichedUtxos || []).reduce((sum, utxo) => {
        const amount = getPrevoutAmountFromRawTx(utxo.rawTxHex, Number(utxo.vout));
        return amount === null ? sum : (sum + amount);
      }, 0n);
      if (inputTotal <= 0n) return null;

      const outputTotal = parseRawTransactionOutputs(txHex).reduce((sum, output) => sum + output.value, 0n);
      const fee = inputTotal - outputTotal;
      return fee >= 0n ? fee : null;
    } catch {
      return null;
    }
  }

  function getPrevoutAmountFromRawTx(rawTxHex: string | null, vout: number) {
    if (!rawTxHex) return null;
    const output = parseRawTransactionOutputs(rawTxHex)[vout];
    return output ? output.value : null;
  }

  function getPrevoutDetailsFromRawTx(rawTxHex: string | null, vout: number) {
    if (!rawTxHex) return null;
    const output = parseRawTransactionOutputs(rawTxHex)[vout];
    if (!output) return null;
    return {
      satoshis: Number(output.value),
      scriptHex: output.scriptHex
    };
  }

  function parseSighashType(sighashType: unknown) {
    const normalized = String(sighashType || 'ALL')
      .toUpperCase()
      .split('|')
      .map((part) => part.trim())
      .filter(Boolean);

    let value = 0;
    normalized.forEach((part) => {
      if (part === 'ALL') value |= 0x01;
      else if (part === 'NONE') value |= 0x02;
      else if (part === 'SINGLE') value |= 0x03;
      else if (part === 'ANYONECANPAY') value |= 0x80;
      else throw new Error('Unsupported sighash type: ' + sighashType);
    });

    return value || 0x01;
  }

  function estimateBase64Bytes(base64: unknown) {
    const normalized = String(base64 || '');
    if (!normalized) return 0;
    const padding = normalized.endsWith('==') ? 2 : (normalized.endsWith('=') ? 1 : 0);
    return Math.floor((normalized.length * 3) / 4) - padding;
  }

  function logAuthScriptDebug(level: 'warn' | 'error', message: string, data?: unknown) {
    if (!DEBUG_AUTHSCRIPT_SIGN) return;
    if (level === 'error') {
      console.error(message, data);
      return;
    }
    console.warn(message, data);
  }

  /** One timing run: phases in order, plus the RPC calls each one made. */
  interface TimingRun {
    label: string;
    started: number;
    phases: Array<{ name: string; ms: number; rpc: string[] }>;
    phaseStart: number;
    rpcSincePhase: string[];
  }

  let activeTiming: TimingRun | null = null;

  function startTiming(label: string): void {
    if (!DEBUG_TIMING) return;
    const now = performance.now();
    activeTiming = { label, started: now, phases: [], phaseStart: now, rpcSincePhase: [] };
  }

  /** Close the phase that was running and open the next one. */
  function markPhase(name: string): void {
    if (!DEBUG_TIMING || !activeTiming) return;
    const now = performance.now();
    activeTiming.phases.push({
      name,
      ms: now - activeTiming.phaseStart,
      rpc: activeTiming.rpcSincePhase
    });
    activeTiming.phaseStart = now;
    activeTiming.rpcSincePhase = [];
  }

  function noteTimingRpc(method: string): void {
    if (!DEBUG_TIMING || !activeTiming) return;
    activeTiming.rpcSincePhase.push(method);
  }

  function endTiming(): void {
    if (!DEBUG_TIMING || !activeTiming) return;
    const run = activeTiming;
    activeTiming = null;
    const total = performance.now() - run.started;

    const rows = run.phases.map((phase) => {
      const counts = phase.rpc.reduce<Record<string, number>>((acc, m) => {
        acc[m] = (acc[m] || 0) + 1;
        return acc;
      }, {});
      return {
        phase: phase.name,
        ms: Math.round(phase.ms),
        '%': `${Math.round((phase.ms / total) * 100)}%`,
        rpc: phase.rpc.length,
        detail: Object.entries(counts).map(([m, n]) => (n > 1 ? `${m}×${n}` : m)).join(' ')
      };
    });

    const totalRpc = run.phases.reduce((n, phase) => n + phase.rpc.length, 0);
    console.log(`[timing] ${run.label}: ${Math.round(total)} ms, ${totalRpc} RPC calls`);
    console.table(rows);
  }

  function logAssetDebug(level: 'warn' | 'error', message: string, data?: unknown) {
    if (!DEBUG_ASSET_OPS) return;
    if (level === 'error') {
      console.error(message, data);
      return;
    }
    console.warn(message, data);
  }

  async function logBuiltAssetTransaction(
    rpc: (method: string, params: unknown[]) => Promise<unknown>,
    label: string,
    buildResult: NeuraiAssetsBuildResult,
    meta: Record<string, unknown>
  ) {
    if (!DEBUG_ASSET_OPS) return;

    let decoded: unknown = null;
    try {
      decoded = await rpc('decoderawtransaction', [buildResult.rawTx]);
    } catch (error) {
      decoded = {
        decodeError: error instanceof Error ? error.message : String(error)
      };
    }

    console.warn(label, {
      ...meta,
      inputs: buildResult.inputs,
      outputs: buildResult.outputs,
      fee: buildResult.fee,
      burnAmount: buildResult.burnAmount,
      rawTx: buildResult.rawTx,
      decoded
    });
  }

  async function resolveAssetUnits(
    rpc: ((method: string, params: unknown[]) => Promise<unknown>) | undefined,
    assetName: string,
    fallback = 0
  ): Promise<number> {
    const normalized = assetName.trim().toUpperCase();
    if (!normalized || !rpc) return fallback;
    if (localAssetUnitsCache.has(normalized)) {
      return localAssetUnitsCache.get(normalized) ?? fallback;
    }

    try {
      const raw = await rpc('getassetdata', [normalized]) as { units?: number } | null;
      const units = Number(raw?.units);
      if (Number.isFinite(units)) {
        localAssetUnitsCache.set(normalized, units);
        return units;
      }
    } catch (_) { }

    return fallback;
  }

  async function createLocalAssetRawTransaction(params: {
    operationType: string | null | undefined;
    inputs: Array<{ txid: string; vout: number }>;
    outputs: NeuraiAssetsBuildResult['outputs'] | Array<Record<string, unknown>>;
    localRawBuild?: NeuraiAssetsLocalRawBuild;
    rpc?: (method: string, params: unknown[]) => Promise<unknown>;
    /** Marker already resolved for this operation; avoids repeating the lookup. */
    assetMarker?: NeuraiCreateTransactionAssetMarker;
  }): Promise<string> {
    const entries = normalizeAssetOutputEntries(params.outputs);
    const operationType = params.localRawBuild?.operationType || params.operationType || inferLocalOperationTypeFromOutputs(params.outputs);
    if (!operationType) {
      throw new Error('Unable to infer asset operation type for local raw transaction creation.');
    }
    const txInputs = toTxInputs(params.inputs);
    const envelope = findXnaEnvelope(entries, operationType);

    // NIP-040: every asset output built here must carry the marker the node
    // it will be published against requires. Without this the inherited `rvn`
    // is emitted by default and the chain rejects it with
    // bad-txns-legacy-asset-marker-after-nip040. It is resolved once per
    // operation and applied at transaction level, so it reaches every output
    // the serializer produces.
    // Normally it arrives already resolved from createNeuraiAssetsClient,
    // which looks it up once per operation and passes it to NeuraiAssets too.
    // It is only looked up here when the caller does not bring it.
    let assetMarker = params.assetMarker;
    if (!assetMarker) {
      if (!params.rpc) {
        throw new Error('An RPC function is required to resolve the NIP-040 asset marker.');
      }
      assetMarker = await resolveAssetMarker(params.rpc, {
        requireField: isTestnetNetwork((state.wallet?.network as string) || 'xna')
      });
    }

    if (params.localRawBuild) {
      const build: NeuraiAssetsLocalRawBuild = {
        operationType: params.localRawBuild.operationType,
        params: rescaleLocalRawBuildParams({
          ...params.localRawBuild.params,
          inputs: txInputs
        })
      };

      if (envelope.burnAddress && envelope.burnAmountSats !== undefined) {
        build.params.burnAddress = envelope.burnAddress;
        build.params.burnAmountSats = envelope.burnAmountSats;
      }

      if (envelope.xnaChangeAddress && envelope.xnaChangeSats !== undefined) {
        build.params.xnaChangeAddress = envelope.xnaChangeAddress;
        build.params.xnaChangeSats = envelope.xnaChangeSats;
      }

      build.params.assetMarker = assetMarker;
      return NeuraiCreateTransaction.createFromOperation(build).rawTx;
    }

    let build:
      | {
        operationType: string;
        params: Record<string, unknown>;
      }
      | null = null;

    switch (operationType) {
      case 'ISSUE_ROOT': {
        const operation = findLogicalOutput(entries, 'issue');
        if (!operation) throw new Error('Missing issue output for local root asset creation.');
        const payload = operation.payload;
        const units = Number(payload.units ?? 0);
        build = {
          operationType,
          params: {
            inputs: txInputs,
            burnAddress: envelope.burnAddress,
            burnAmountSats: envelope.burnAmountSats,
            xnaChangeAddress: envelope.xnaChangeAddress,
            xnaChangeSats: envelope.xnaChangeSats,
            toAddress: operation.address,
            assetName: asStringValue(payload.asset_name),
            quantityRaw: logicalAssetQuantityToRaw(payload.asset_quantity, units),
            units,
            reissuable: asBooleanFlag(payload.reissuable, true),
            ipfsHash: maybeIpfsHash(payload, 'has_ipfs', 'ipfs_hash')
          }
        };
        break;
      }

      case 'ISSUE_SUB': {
        const operation = findLogicalOutput(entries, 'issue');
        if (!operation) throw new Error('Missing issue output for local sub-asset creation.');
        const payload = operation.payload;
        const ownerTransfer = findTransferOutput(entries);
        const units = Number(payload.units ?? 0);
        build = {
          operationType,
          params: {
            inputs: txInputs,
            burnAddress: envelope.burnAddress,
            burnAmountSats: envelope.burnAmountSats,
            xnaChangeAddress: envelope.xnaChangeAddress,
            xnaChangeSats: envelope.xnaChangeSats,
            toAddress: operation.address,
            assetName: asStringValue(payload.asset_name),
            quantityRaw: logicalAssetQuantityToRaw(payload.asset_quantity, units),
            units,
            reissuable: asBooleanFlag(payload.reissuable, true),
            ipfsHash: maybeIpfsHash(payload, 'has_ipfs', 'ipfs_hash'),
            parentOwnerAddress: ownerTransfer?.address
          }
        };
        break;
      }

      case 'ISSUE_DEPIN': {
        const operation = findLogicalOutput(entries, 'issue');
        if (!operation) throw new Error('Missing issue output for local DePIN creation.');
        const payload = operation.payload;
        build = {
          operationType,
          params: {
            inputs: txInputs,
            burnAddress: envelope.burnAddress,
            burnAmountSats: envelope.burnAmountSats,
            xnaChangeAddress: envelope.xnaChangeAddress,
            xnaChangeSats: envelope.xnaChangeSats,
            toAddress: operation.address,
            assetName: asStringValue(payload.asset_name),
            quantityRaw: logicalAssetQuantityToRaw(payload.asset_quantity, 0),
            reissuable: asBooleanFlag(payload.reissuable, true),
            ipfsHash: maybeIpfsHash(payload, 'has_ipfs', 'ipfs_hash')
          }
        };
        break;
      }

      case 'ISSUE_UNIQUE': {
        const operation = findLogicalOutput(entries, 'issue_unique');
        if (!operation) throw new Error('Missing issue_unique output for local NFT creation.');
        const payload = operation.payload;
        build = {
          operationType,
          params: {
            inputs: txInputs,
            burnAddress: envelope.burnAddress,
            burnAmountSats: envelope.burnAmountSats,
            xnaChangeAddress: envelope.xnaChangeAddress,
            xnaChangeSats: envelope.xnaChangeSats,
            toAddress: operation.address,
            rootName: asStringValue(payload.root_name),
            assetTags: Array.isArray(payload.asset_tags) ? payload.asset_tags.map((entry) => asStringValue(entry)).filter(Boolean) : [],
            ipfsHashes: Array.isArray(payload.ipfs_hashes)
              ? payload.ipfs_hashes.map((entry) => asOptionalStringValue(entry))
              : undefined
          }
        };
        break;
      }

      case 'ISSUE_QUALIFIER':
      case 'ISSUE_SUB_QUALIFIER': {
        const operation = findLogicalOutput(entries, 'issue_qualifier');
        if (!operation) throw new Error('Missing issue_qualifier output for local qualifier creation.');
        const payload = operation.payload;
        const changeQuantity = amountText(payload.change_quantity) ?? undefined;
        build = {
          operationType,
          params: {
            inputs: txInputs,
            burnAddress: envelope.burnAddress,
            burnAmountSats: envelope.burnAmountSats,
            xnaChangeAddress: envelope.xnaChangeAddress,
            xnaChangeSats: envelope.xnaChangeSats,
            toAddress: operation.address,
            assetName: asStringValue(payload.asset_name),
            quantityRaw: logicalAssetQuantityToRaw(payload.asset_quantity, 0),
            ipfsHash: maybeIpfsHash(payload, 'has_ipfs', 'ipfs_hash'),
            rootChangeAddress: asOptionalStringValue(payload.root_change_address),
            changeQuantityRaw: changeQuantity !== undefined
              ? NeuraiCreateTransaction.assetUnitsToRaw(changeQuantity)
              : undefined
          }
        };
        break;
      }

      case 'ISSUE_RESTRICTED': {
        const operation = findLogicalOutput(entries, 'issue_restricted');
        if (!operation) throw new Error('Missing issue_restricted output for local restricted creation.');
        const payload = operation.payload;
        const units = Number(payload.units ?? 0);
        build = {
          operationType,
          params: {
            inputs: txInputs,
            burnAddress: envelope.burnAddress,
            burnAmountSats: envelope.burnAmountSats,
            xnaChangeAddress: envelope.xnaChangeAddress,
            xnaChangeSats: envelope.xnaChangeSats,
            toAddress: operation.address,
            assetName: asStringValue(payload.asset_name),
            quantityRaw: logicalAssetQuantityToRaw(payload.asset_quantity, units),
            verifierString: asStringValue(payload.verifier_string),
            units,
            reissuable: asBooleanFlag(payload.reissuable, true),
            ipfsHash: maybeIpfsHash(payload, 'has_ipfs', 'ipfs_hash'),
            ownerChangeAddress: asOptionalStringValue(payload.owner_change_address)
          }
        };
        break;
      }

      case 'REISSUE': {
        const operation = findLogicalOutput(entries, 'reissue');
        if (!operation) throw new Error('Missing reissue output for local asset reissue.');
        const payload = operation.payload;
        const assetName = asStringValue(payload.asset_name);
        const units = await resolveAssetUnits(params.rpc, assetName, 0);
        build = {
          operationType,
          params: {
            inputs: txInputs,
            burnAddress: envelope.burnAddress,
            burnAmountSats: envelope.burnAmountSats,
            xnaChangeAddress: envelope.xnaChangeAddress,
            xnaChangeSats: envelope.xnaChangeSats,
            toAddress: operation.address,
            assetName,
            quantityRaw: logicalAssetQuantityToRaw(payload.asset_quantity, units),
            units,
            reissuable: payload.reissuable === undefined ? undefined : asBooleanFlag(payload.reissuable, true),
            ipfsHash: asOptionalStringValue(payload.ipfs_hash),
            ownerChangeAddress: asOptionalStringValue(payload.owner_change_address)
          }
        };
        break;
      }

      case 'REISSUE_RESTRICTED': {
        const operation = findLogicalOutput(entries, 'reissue_restricted');
        if (!operation) throw new Error('Missing reissue_restricted output for local restricted reissue.');
        const payload = operation.payload;
        const assetName = asStringValue(payload.asset_name);
        const units = await resolveAssetUnits(params.rpc, assetName, 0);
        build = {
          operationType,
          params: {
            inputs: txInputs,
            burnAddress: envelope.burnAddress,
            burnAmountSats: envelope.burnAmountSats,
            xnaChangeAddress: envelope.xnaChangeAddress,
            xnaChangeSats: envelope.xnaChangeSats,
            toAddress: operation.address,
            assetName,
            quantityRaw: logicalAssetQuantityToRaw(payload.asset_quantity, units),
            units,
            verifierString: asOptionalStringValue(payload.verifier_string),
            reissuable: payload.reissuable === undefined ? undefined : asBooleanFlag(payload.reissuable, true),
            ipfsHash: asOptionalStringValue(payload.ipfs_hash),
            ownerChangeAddress: asOptionalStringValue(payload.owner_change_address)
          }
        };
        break;
      }

      case 'TAG_ADDRESSES':
      case 'UNTAG_ADDRESSES': {
        const operation = findLogicalOutput(entries, operationType === 'UNTAG_ADDRESSES' ? 'untag_addresses' : 'tag_addresses');
        if (!operation) throw new Error('Missing tag/untag output for local qualifier assignment.');
        const payload = operation.payload;
        const changeQuantity = amountText(payload.change_quantity) ?? '0';
        build = {
          operationType,
          params: {
            inputs: txInputs,
            qualifierName: asStringValue(payload.qualifier),
            targetAddresses: Array.isArray(payload.addresses) ? payload.addresses.map((entry) => asStringValue(entry)).filter(Boolean) : [],
            burnAddress: envelope.burnAddress || operation.address,
            burnAmountSats: envelope.burnAmountSats ?? 0n,
            xnaChangeAddress: envelope.xnaChangeAddress || operation.address,
            xnaChangeSats: envelope.xnaChangeSats ?? 0n,
            qualifierChangeAddress: operation.address,
            qualifierChangeAmountRaw: NeuraiCreateTransaction.assetUnitsToRaw(changeQuantity),
            nullAssetDestinationMode: AUTHSCRIPT_NULL_ASSET_MODE
          }
        };
        break;
      }

      case 'FREEZE_ADDRESSES':
      case 'UNFREEZE_ADDRESSES': {
        const operation = findLogicalOutput(entries, operationType === 'UNFREEZE_ADDRESSES' ? 'unfreeze_addresses' : 'freeze_addresses');
        if (!operation) throw new Error('Missing freeze/unfreeze address output for local creation.');
        const payload = operation.payload;
        build = {
          operationType,
          params: {
            inputs: txInputs,
            assetName: asStringValue(payload.asset_name),
            targetAddresses: Array.isArray(payload.addresses) ? payload.addresses.map((entry) => asStringValue(entry)).filter(Boolean) : [],
            ownerChangeAddress: operation.address,
            xnaChangeAddress: envelope.xnaChangeAddress,
            xnaChangeSats: envelope.xnaChangeSats,
            nullAssetDestinationMode: AUTHSCRIPT_NULL_ASSET_MODE
          }
        };
        break;
      }

      case 'FREEZE_ASSET':
      case 'UNFREEZE_ASSET': {
        const operation = findLogicalOutput(entries, operationType === 'UNFREEZE_ASSET' ? 'unfreeze_asset' : 'freeze_asset');
        if (!operation) throw new Error('Missing freeze/unfreeze asset output for local creation.');
        const payload = operation.payload;
        build = {
          operationType,
          params: {
            inputs: txInputs,
            assetName: asStringValue(payload.asset_name),
            ownerChangeAddress: operation.address,
            xnaChangeAddress: envelope.xnaChangeAddress,
            xnaChangeSats: envelope.xnaChangeSats
          }
        };
        break;
      }

      case 'TRANSFER': {
        // neurai-assets' TransferBuilder emits plain XNA-change outputs ({ addr: number })
        // plus one `{ transfer: { name: amount } }` output per recipient, asset change, and
        // (for DePIN) the returned owner token. Split them back into payments/transfers and
        // reuse the same serializer the rest of the send path uses.
        const payments: NeuraiCreateTransactionTxPaymentOutput[] = [];
        const transfers: NeuraiCreateTransactionTransferOutput[] = [];
        for (const entry of entries) {
          const value = entry.value;
          const xna = amountText(value);
          if (xna !== null) {
            payments.push({ address: entry.address, valueSats: NeuraiCreateTransaction.xnaToSatoshis(xna) });
          } else if (value && typeof value === 'object' && !Array.isArray(value)
                     && (value as Record<string, unknown>).transfer) {
            const map = (value as Record<string, unknown>).transfer as Record<string, unknown>;
            for (const [aName, amt] of Object.entries(map)) {
              transfers.push({
                address: entry.address,
                assetName: aName,
                amountRaw: NeuraiCreateTransaction.assetUnitsToRaw(requireAmountText(amt, `${aName} amount`)),
              });
            }
          }
        }
        return NeuraiCreateTransaction.createStandardAssetTransferTransaction({
          inputs: txInputs,
          payments,
          transfers,
          assetMarker,
        }).rawTx;
      }

      default:
        throw new Error(`Unsupported local asset operation: ${operationType}`);
    }

    if (!build) {
      throw new Error(`Unable to build local asset operation: ${operationType}`);
    }

    build.params.assetMarker = assetMarker;
    return NeuraiCreateTransaction.createFromOperation(build).rawTx;
  }

  /**
   * NeuraiAssets with the transaction built locally.
   *
   * The NIP-040 marker is resolved ONCE here and shared by both paths: it is
   * passed to NeuraiAssets as `config.assetMarker` — so it never looks it up
   * again — and to the local builder that replaces `createrawtransaction`.
   * Besides saving a round trip per operation, it guarantees both use exactly
   * the same value: two lookups could land on opposite sides of an
   * activation.
   */
  /**
   * One marker cache per popup session. The logic lives in
   * ./expanded/asset-marker so `node --test` can exercise it; what remains
   * here is the instance and where the network key comes from.
   */
  const assetMarkerCache = createAssetMarkerCache();

  /**
   * The cache key. Warming and the operation must derive it the same way, or
   * warming queries one network and the operation misses its entry.
   */
  function markerNetworkKey(network: string | undefined): string {
    return network || 'xna';
  }

  /** Starts the marker lookup without waiting for it. */
  function warmAssetMarker(): void {
    const wallet = state.wallet as Record<string, unknown> | null;
    if (!wallet || !wallet.address) return;
    const network = markerNetworkKey(wallet.network as string | undefined);
    assetMarkerCache.warm(network, buildRpcFn(network));
  }

  async function createNeuraiAssetsClient(
    rpc: (method: string, params: unknown[]) => Promise<unknown>,
    config: NeuraiAssetsConfig
  ): Promise<NeuraiAssets> {
    const assetMarker = await assetMarkerCache.resolve(markerNetworkKey(config.network), rpc);
    const instance = new NeuraiAssets(rpc, { ...config, assetMarker }) as NeuraiAssets & {
      rpc: (method: string, params: unknown[]) => Promise<unknown>;
      __localCreateTransactionOperationType?: string;
      [key: string]: unknown;
    };

    const originalRpc = instance.rpc.bind(instance);
    instance.rpc = async (method: string, params: unknown[]) => {
      if (method === 'createrawtransaction') {
        const [inputs, outputs] = Array.isArray(params) ? params : [];
        return createLocalAssetRawTransaction({
          operationType: instance.__localCreateTransactionOperationType,
          inputs: Array.isArray(inputs) ? inputs as Array<{ txid: string; vout: number }> : [],
          outputs: Array.isArray(outputs) ? outputs as Array<Record<string, unknown>> : [],
          rpc,
          assetMarker
        });
      }
      return originalRpc(method, params);
    };

    const wrapOperationMethod = (
      methodName: string,
      resolver: string | ((params: Record<string, unknown>) => string)
    ) => {
      const original = instance[methodName];
      if (typeof original !== 'function') return;
      instance[methodName] = async (params: Record<string, unknown>) => {
        const previous = instance.__localCreateTransactionOperationType;
        instance.__localCreateTransactionOperationType = typeof resolver === 'function' ? resolver(params || {}) : resolver;
        try {
          return await (original as (params: Record<string, unknown>) => Promise<unknown>).call(instance, params);
        } finally {
          instance.__localCreateTransactionOperationType = previous;
        }
      };
    };

    wrapOperationMethod('createRootAsset', 'ISSUE_ROOT');
    wrapOperationMethod('createSubAsset', 'ISSUE_SUB');
    wrapOperationMethod('createDepinAsset', 'ISSUE_DEPIN');
    wrapOperationMethod('transferAsset', 'TRANSFER');
    wrapOperationMethod('createUniqueAssets', 'ISSUE_UNIQUE');
    wrapOperationMethod('createQualifier', (params) => {
      const qualifierName = asStringValue(params.qualifierName);
      return qualifierName.includes('/') ? 'ISSUE_SUB_QUALIFIER' : 'ISSUE_QUALIFIER';
    });
    wrapOperationMethod('createRestrictedAsset', 'ISSUE_RESTRICTED');
    wrapOperationMethod('reissueAsset', 'REISSUE');
    wrapOperationMethod('tagAddresses', 'TAG_ADDRESSES');
    wrapOperationMethod('untagAddresses', 'UNTAG_ADDRESSES');
    wrapOperationMethod('reissueRestrictedAsset', 'REISSUE_RESTRICTED');
    wrapOperationMethod('freezeAddresses', 'FREEZE_ADDRESSES');
    wrapOperationMethod('unfreezeAddresses', 'UNFREEZE_ADDRESSES');
    wrapOperationMethod('freezeAssetGlobally', 'FREEZE_ASSET');
    wrapOperationMethod('unfreezeAssetGlobally', 'UNFREEZE_ASSET');

    return instance;
  }

  async function rebuildAssetTxWithExtraFee(
    buildResult: NeuraiAssetsBuildResult,
    walletAddress: string,
    additionalFeeSats: number,
    rpc: (method: string, params: unknown[]) => Promise<unknown>
  ): Promise<NeuraiAssetsBuildResult> {
    if (additionalFeeSats <= 0) return buildResult;

    const adjustedOutputs = cloneAssetOutputs(buildResult.outputs);
    let changeIndex = adjustedOutputs.findIndex((output) => {
      const [address, value] = Object.entries(output)[0] || [];
      return amountText(value) !== null && address === walletAddress && !isLikelyBurnAddress(address);
    });

    if (changeIndex < 0) {
      changeIndex = adjustedOutputs.findIndex((output) => {
        const [address, value] = Object.entries(output)[0] || [];
        return amountText(value) !== null && !isLikelyBurnAddress(address);
      });
    }

    if (changeIndex < 0) {
      throw new Error('Unable to increase AuthScript relay fee automatically: change output not found.');
    }

    const [changeAddress, changeValueRaw] = Object.entries(adjustedOutputs[changeIndex])[0] as [string, unknown];
    const currentChangeSats = xnaToSatoshis(amountText(changeValueRaw) ?? 0);
    const updatedChangeSats = currentChangeSats - additionalFeeSats;
    if (updatedChangeSats <= 0) {
      throw new Error('Not enough XNA change available to raise the AuthScript relay fee.');
    }

    adjustedOutputs[changeIndex] = { [changeAddress]: satoshisToXna(updatedChangeSats) };

    const rawTx = await createLocalAssetRawTransaction({
      operationType: buildResult.operationType,
      inputs: buildResult.inputs.map((input) => ({ txid: input.txid, vout: input.vout })),
      outputs: adjustedOutputs,
      localRawBuild: buildResult.localRawBuild,
      rpc
    });

    const updatedFeeSats = xnaToSatoshis(buildResult.fee) + additionalFeeSats;
    return {
      ...buildResult,
      rawTx,
      outputs: adjustedOutputs,
      fee: satoshisToXna(updatedFeeSats)
    };
  }

  async function ensureAuthScriptAssetRelayFee(
    buildResult: NeuraiAssetsBuildResult,
    signedHex: string,
    walletAddress: string,
    rpcUrl: string,
    rpc: (method: string, params: unknown[]) => Promise<unknown>,
    contextLabel = 'asset-tx'
  ) {
    let currentBuildResult = buildResult;
    let currentSignedHex = signedHex;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      // Neither read feeds the other: the size does not depend on the fee
      // rate nor the other way round. Asking for both at once saves a whole
      // round trip on every check.
      const [decoded, feeEstimate] = await Promise.all([
        rpc('decoderawtransaction', [currentSignedHex]) as Promise<{
          vsize?: number;
          size?: number;
          weight?: number;
        } | null>,
        // SAME confirmation target as neurai-assets (UTXOSelector.getFeeRate
        // uses 20). With 6 this check demanded a higher rate than the builder
        // had budgeted, so as soon as the network returns different estimates
        // per target — regtest does not, mainnet does — every asset operation
        // rebuilt and re-signed with nothing actually wrong. The 0.015 floor
        // is what guards the relay minimum; the target only has to match.
        rpc('estimatesmartfee', [20]).catch(() => null) as Promise<{ feerate?: number } | null>
      ]);
      // The node charges by VSIZE, which already discounts the witness. Taking
      // the largest of the three fields picked `size` instead — the raw
      // serialized length — and for an AuthScript spend those are far apart:
      // a PQ input carries an ML-DSA signature and public key, so a
      // transaction the node reports as vsize 1193 has size 4003.
      //
      // The consequences were both a guaranteed rebuild (the fee could never
      // satisfy a threshold computed from 3.4x the chargeable size) and, once
      // it rebuilt, a fee 3.4x larger than the network asks for. Prefer vsize;
      // fall back to size only for a node that does not report it, where the
      // two are the same thing.
      const vsize = Number(decoded?.vsize)
        || Math.ceil(Number(decoded?.weight || 0) / 4)
        || Number(decoded?.size || 0);
      if (!Number.isFinite(vsize) || vsize <= 0) return { buildResult: currentBuildResult, signedHex: currentSignedHex };

      const feeRate = Math.max(Number(feeEstimate?.feerate || 0), 0.015);

      // Two different numbers, on purpose.
      //
      // `minimumFeeSats` is what the node actually demands for this vsize, and
      // it is the ONLY thing that may trigger a rebuild. `targetFeeSats` adds a
      // 10% margin and is what a rebuild aims for, so the second pass clears
      // the bar instead of landing exactly on it.
      //
      // Until now a single number did both jobs, with the margin baked in. A
      // correctly estimated fee is by definition 10% below a 10%-inflated
      // threshold, so every AuthScript asset operation rebuilt and re-signed
      // once, unconditionally — a decode, an estimate, a marker lookup, a
      // prevout fetch and a second decode/estimate that changed nothing. It
      // was invisible while the fee estimate was too low anyway; once
      // neurai-assets started sizing PQ inputs and asset payloads correctly,
      // that guaranteed round trip became the slowest part of creating an
      // asset.
      // In integer satoshis, not through a float rate. `(vsize / 1000) *
      // feeRate * 1e8` looks equivalent but is not: for 1193 vbytes at
      // 0.015 XNA/kB it yields 1789500.0000000002, which Math.ceil turns into
      // one satoshi MORE than neurai-assets budgets for the very same
      // transaction. That single satoshi is enough to fail the comparison and
      // rebuild, so the float form would keep the redundant round trip alive
      // even without the 10% margin.
      const feeRateSatsPerKb = Math.round(feeRate * 1e8);
      const minimumFeeSats = Math.ceil((vsize * feeRateSatsPerKb) / 1000);
      const targetFeeSats = Math.ceil(minimumFeeSats * 1.1);
      const currentFeeSats = xnaToSatoshis(currentBuildResult.fee);

      if (currentFeeSats >= minimumFeeSats) {
        return { buildResult: currentBuildResult, signedHex: currentSignedHex };
      }

      const additionalFeeSats = targetFeeSats - currentFeeSats;
      logAuthScriptDebug('warn', `[${contextLabel}][authscript-fee] Rebuilding AuthScript asset transaction with higher relay fee`, {
        walletAddress,
        vsize,
        feeRate,
        currentFeeXna: currentBuildResult.fee,
        minimumFeeXna: satoshisToXna(minimumFeeSats),
        targetFeeXna: satoshisToXna(targetFeeSats),
        additionalFeeXna: satoshisToXna(additionalFeeSats)
      });

      currentBuildResult = await rebuildAssetTxWithExtraFee(
        currentBuildResult,
        walletAddress,
        additionalFeeSats,
        rpc
      );
      currentSignedHex = await signRawTx(currentBuildResult.rawTx, rpcUrl);
    }

    return { buildResult: currentBuildResult, signedHex: currentSignedHex };
  }

  // ── Create Asset ───────────────────────────────────────────────────────────

  /** RPC endpoint of a network: the one set in Settings, or the built-in default. */
  function rpcUrlFor(network: string): string {
    return isTestnetNetwork(network)
      ? (state.settings.rpcTestnet || C.RPC_URL_TESTNET)
      : (state.settings.rpcMainnet || C.RPC_URL);
  }

  /** Resolve when `url` serves the chain of `network` (checked once per endpoint). */
  function assertChainOf(url: string, network: string): Promise<void> {
    return assertRpcChain(url, network, (method, params) => jsonRpc(url, method, params, 'neurai-chain-check'));
  }

  function buildRpcFn(network: string): (method: string, params: unknown[]) => Promise<unknown> {
    const url = rpcUrlFor(network);
    return async (method: string, params: unknown[]): Promise<unknown> => {
      // Once per endpoint: refuse a node of another chain (the testnet before
      // its 2026-11-05 reset answers like the new one) before using its data.
      await assertChainOf(url, network);
      noteTimingRpc(method);
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '1.0', id: 'neurai-assets', method, params })
      });
      const data = await resp.json() as { result?: unknown; error?: { message: string } | string };
      if (data.error) {
        const msg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
        throw new Error(msg);
      }
      return data.result;
    };
  }

  function renderVerifierPreview() {
    const value = elements.caVerifier!.value.trim();
    elements.caVerifierPreview!.textContent = value || 'No verifier selected';
    elements.caVerifierPreview!.classList.toggle('is-empty', !value);
  }

  function appendVerifierToken(token: string) {
    const normalizedToken = token.trim().toUpperCase();
    if (!normalizedToken) return;

    const current = elements.caVerifier!.value.trim();
    const endsWithOperator = /(?:^|[\s(])(?:&|\|)$/.test(current) || /!$/.test(current);
    const nextValue = current
      ? (endsWithOperator ? `${current} ${normalizedToken}` : `${current} & ${normalizedToken}`)
      : normalizedToken;

    elements.caVerifier!.value = nextValue.trim();
    renderVerifierPreview();
  }

  function appendVerifierOperator(operator: '&' | '|') {
    const current = elements.caVerifier!.value.trim();
    if (!current || /(?:&|\||!)$/.test(current)) return;
    elements.caVerifier!.value = `${current} ${operator}`;
    renderVerifierPreview();
  }

  async function checkQualifierAssigned(
    neuraiAssets: NeuraiAssets,
    rpc: (method: string, params: unknown[]) => Promise<unknown>,
    address: string,
    qualifierName: string
  ): Promise<boolean> {
    try {
      if (await neuraiAssets.checkAddressTag(address, qualifierName)) {
        return true;
      }
    } catch (_) { }

    try {
      const listedTags = await rpc('listtagsforaddress', [address]) as unknown;
      const tags = Array.isArray(listedTags)
        ? listedTags
        : (listedTags && typeof listedTags === 'object' ? Object.keys(listedTags as Record<string, unknown>) : []);
      return tags.some((tag) => String(tag).toUpperCase() === qualifierName.toUpperCase());
    } catch (_) {
      return false;
    }
  }

  async function callRpcUrl<T = unknown>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '1.0',
        id: `${method}-debug`,
        method,
        params
      })
    });
    const text = await response.text();
    if (!text) {
      throw new Error(`Empty RPC response for ${method}`);
    }
    const data = JSON.parse(text) as {
      result?: T;
      error?: { message?: string; data?: unknown } | string;
    };
    if (data.error) {
      const msg = typeof data.error === 'string'
        ? data.error
        : data.error.message || String(data.error.data || `RPC ${method} failed`);
      throw new Error(msg);
    }
    return data.result as T;
  }

  function extractTagOperation(buildResult: NeuraiAssetsBuildResult | null | undefined) {
    const outputs = Array.isArray(buildResult?.outputs)
      ? buildResult?.outputs as Array<Record<string, unknown>>
      : Object.entries((buildResult?.outputs || {}) as Record<string, unknown>).map(([address, value]) => ({ [address]: value }));

    for (const output of outputs) {
      const value = Object.values(output)[0] as Record<string, unknown> | undefined;
      if (!value || typeof value !== 'object') continue;

      const tagOp = value.tag_addresses as Record<string, unknown> | undefined;
      if (tagOp) {
        return {
          type: 'TAG' as const,
          qualifierName: String(tagOp.qualifier || ''),
          addresses: Array.isArray(tagOp.addresses) ? tagOp.addresses.map((entry) => String(entry || '').trim()).filter(Boolean) : []
        };
      }

      const untagOp = value.untag_addresses as Record<string, unknown> | undefined;
      if (untagOp) {
        return {
          type: 'UNTAG' as const,
          qualifierName: String(untagOp.qualifier || ''),
          addresses: Array.isArray(untagOp.addresses) ? untagOp.addresses.map((entry) => String(entry || '').trim()).filter(Boolean) : []
        };
      }
    }

    return null;
  }

  async function buildTagRejectDiagnostics(
    rpcUrl: string,
    buildResult: NeuraiAssetsBuildResult | null | undefined
  ): Promise<string | null> {
    const tagOperation = extractTagOperation(buildResult);
    if (!tagOperation || !tagOperation.qualifierName || tagOperation.addresses.length === 0) {
      return null;
    }

    try {
      const [addressesForTag, checkResults] = await Promise.all([
        callRpcUrl<string[]>(rpcUrl, 'listaddressesfortag', [tagOperation.qualifierName]).catch(() => []),
        Promise.all(
          tagOperation.addresses.map(async (target) => ({
            target,
            hasTag: await callRpcUrl<boolean>(rpcUrl, 'checkaddresstag', [target, tagOperation.qualifierName]).catch(() => false)
          }))
        )
      ]);

      const authScriptTargets = tagOperation.addresses.filter(isAuthScriptAddress);
      const checksSummary = checkResults
        .map((entry) => `${entry.target}=${entry.hasTag ? 'true' : 'false'}`)
        .join(', ');
      const listedSummary = addressesForTag.length ? addressesForTag.join(', ') : '[]';
      const authScriptNote = authScriptTargets.length
        ? ` AuthScript targets in tx: ${authScriptTargets.join(', ')}.`
        : '';

      return `Node diagnostics for ${tagOperation.type} ${tagOperation.qualifierName}: `
        + `checkaddresstag => ${checksSummary}; `
        + `listaddressesfortag => ${listedSummary}.${authScriptNote}`;
    } catch (error) {
      return `Unable to load node diagnostics: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  function appendSelectedVerifier(negated = false) {
    const selected = elements.caVerifierSelect!.value.trim().toUpperCase();
    if (!selected) return;
    appendVerifierToken(negated ? `!${selected}` : selected);
  }

  async function loadAvailableVerifierTags() {
    const select = elements.caVerifierSelect!;
    const hint = elements.caVerifierHint!;
    select.innerHTML = '<option value="">-- Select qualifier tag --</option>';
    hint.textContent = 'Loading qualifier tags…';
    elements.caLoadVerifiersBtn!.disabled = true;

    try {
      const wallet = state.wallet as Record<string, unknown> | null;
      if (!wallet?.address) {
        hint.textContent = 'No wallet loaded.';
        return;
      }

      const network = (wallet.network as string) || 'xna';
      const address = wallet.address as string;
      const rpc = buildRpcFn(network);
      const neuraiAssets = await createNeuraiAssetsClient(rpc, {
        network,
        addresses: ownAddresses(),
        changeAddress: address,
        toAddress: address,
      });

      const [linkedTagsRaw, balances] = await Promise.all([
        neuraiAssets.listTagsForAddress(address).catch(() => rpc('listtagsforaddress', [address]).catch(() => [])),
        rpc('listassetbalancesbyaddress', [address]).catch(() => ({})),
      ]);

      const linkedTags = normalizeQualifierTags(linkedTagsRaw);
      const ownedQualifierAssets = Object.entries((balances || {}) as Record<string, number>)
        .filter(([name, amount]) => name.startsWith('#') && !name.endsWith('!') && Number(amount) > 0)
        .map(([name]) => name.toUpperCase());

      const availableTags = [...new Set([...linkedTags, ...ownedQualifierAssets])].sort();

      if (availableTags.length === 0) {
        hint.textContent = 'No qualifier assets or linked tags found for this account.';
        return;
      }

      availableTags.forEach(name => {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        select.appendChild(opt);
      });

      const linkedCount = linkedTags.length;
      const ownedCount = ownedQualifierAssets.filter(name => !linkedTags.includes(name)).length;
      hint.textContent = `${availableTags.length} qualifier tag${availableTags.length !== 1 ? 's' : ''} available`
        + (linkedCount || ownedCount ? ` (${linkedCount} linked${ownedCount ? `, ${ownedCount} owned` : ''})` : '');
    } catch (err) {
      hint.textContent = 'Failed to load: ' + (err as Error).message;
    } finally {
      elements.caLoadVerifiersBtn!.disabled = false;
    }
  }

  async function loadRestrictedBaseAssets() {
    const select = elements.caRestrictedBaseSelect!;
    const hint = elements.caRestrictedBaseHint!;
    select.innerHTML = '<option value="">-- Select root asset --</option>';
    hint.textContent = 'Loading root assets…';
    elements.caLoadRestrictedBasesBtn!.disabled = true;

    try {
      const wallet = state.wallet as Record<string, unknown> | null;
      if (!wallet?.address) {
        hint.textContent = 'No wallet loaded.';
        return;
      }

      const network = (wallet.network as string) || 'xna';
      const address = wallet.address as string;
      const rpc = buildRpcFn(network);
      const balances = await rpc('listassetbalancesbyaddress', [address]) as Record<string, number> | null;

      const baseAssets = balances
        ? Object.keys(balances)
            .filter(name => name.endsWith('!') && balances[name] > 0)
            .map(name => name.slice(0, -1))
            .filter(name => !name.startsWith('#') && !name.startsWith('$') && !name.includes('/') && !name.includes('#'))
        : [];

      const selectableAssets = [...new Set(baseAssets)].sort();

      if (selectableAssets.length === 0) {
        hint.textContent = 'No root assets found that you can convert to restricted.';
        return;
      }

      selectableAssets.forEach(name => {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = `${name} -> $${name}`;
        select.appendChild(opt);
      });

      hint.textContent = `${selectableAssets.length} root asset${selectableAssets.length !== 1 ? 's' : ''} available for restricted issuance`;
    } catch (err) {
      hint.textContent = 'Failed to load: ' + (err as Error).message;
    } finally {
      elements.caLoadRestrictedBasesBtn!.disabled = false;
    }
  }

  function updateCreateAssetUI() {
    // The user still has to pick a type and type a name: plenty of time for
    // the marker to arrive before they press the button.
    warmAssetMarker();

    const type = state.createAssetType;
    const isSub = type === 'SUB';
    const isUnique = type === 'UNIQUE';
    const isQualifier = type === 'QUALIFIER';
    const isRestricted = type === 'RESTRICTED';
    const isReissue = type === 'REISSUE';
    const needsParent = isSub || isUnique || isReissue;
    const usesAssetNameInput = !needsParent && !isRestricted;

    // Everything DEPIN lives in its own tab. If the state was left on DEPIN
    // — from an earlier session, say — fall back to Root instead of leaving
    // active a type this form no longer knows how to build.
    if (type === 'DEPIN') {
      state.createAssetType = 'ROOT';
      updateCreateAssetUI();
      return;
    }

    // Tab active state
    elements.assetTypeTabs!.querySelectorAll('.asset-type-tab').forEach(btn => {
      btn.classList.toggle('active', (btn as HTMLElement).dataset.type === type);
    });

    // Asset name field: hidden when type uses parent selector instead
    elements.caAssetNameGroup!.classList.toggle('hidden', !usesAssetNameInput);

    // Parent selector: shown for SUB, UNIQUE, and REISSUE
    elements.caParentSelectGroup!.classList.toggle('hidden', !needsParent);
    elements.caRestrictedBaseGroup!.classList.toggle('hidden', !isRestricted);
    elements.caSubNameGroup!.classList.toggle('hidden', !isSub);
    elements.caTagGroup!.classList.toggle('hidden', !isUnique);

    if (isSub) {
      elements.caParentSelectLabel!.textContent = 'Parent Asset';
      elements.caParentSelectHint!.textContent = 'Select the owner token (ASSET!) you control';
    } else if (isUnique) {
      elements.caParentSelectLabel!.textContent = 'Root Asset';
      elements.caParentSelectHint!.textContent = 'Select the root asset (ASSET!) you control';
    } else if (isReissue) {
      elements.caParentSelectLabel!.textContent = 'Asset to Reissue';
      elements.caParentSelectHint!.textContent = 'Select the owner token of the asset to mint more';
    }

    // Quantity: hidden for UNIQUE
    elements.caQuantityGroup!.classList.toggle('hidden', isUnique);
    elements.caQuantityLabel!.textContent = isReissue ? 'Additional Quantity' : 'Quantity';

    // Units: hidden for QUALIFIER, UNIQUE, REISSUE (units can't change on reissue)
    elements.caUnitsGroup!.classList.toggle('hidden', isQualifier || isUnique || isReissue);

    // Reissuable: hidden for QUALIFIER and UNIQUE; label changes for REISSUE
    elements.caReissuableGroup!.classList.toggle('hidden', isQualifier || isUnique);
    if (isReissue) {
      elements.caReissuable!.checked = true; // default: keep reissuable
      elements.caReissuableLabel!.textContent = 'Keep reissuable (uncheck to lock supply permanently)';
    } else {
      elements.caReissuableLabel!.textContent = 'Reissuable — can mint more supply later';
    }

    // Verifier: only for RESTRICTED
    elements.caVerifierGroup!.classList.toggle('hidden', !isRestricted);
    if (isRestricted && elements.caVerifierSelect!.options.length <= 1) {
      loadAvailableVerifierTags();
    }
    if (isRestricted && elements.caRestrictedBaseSelect!.options.length <= 1) {
      loadRestrictedBaseAssets();
    }

    // Button label
    elements.caCreateBtn!.textContent = isReissue ? 'Reissue Asset' : 'Create Asset';

    // Placeholders and hints per type
    if (type === 'ROOT') {
      elements.caAssetName!.placeholder = 'MYTOKEN';
      elements.caAssetNameHint!.textContent = '3–30 uppercase letters, numbers, _ or .';
    } else if (type === 'QUALIFIER') {
      elements.caAssetName!.placeholder = 'MYKYCTOKEN';
      elements.caAssetNameHint!.textContent = 'Name without # prefix — e.g. KYC_VERIFIED';
      elements.caQuantity!.max = '10';
      elements.caQuantity!.placeholder = '1';
    } else if (type === 'RESTRICTED') {
      elements.caRestrictedBaseHint!.textContent = 'Select the root asset you control; the addon will issue its restricted form as $ASSET.';
    }

    // Reset quantity limits when leaving QUALIFIER
    if (!isQualifier) {
      elements.caQuantity!.max = '21000000000';
      elements.caQuantity!.placeholder = '1000000';
    }

    elements.caAssetName!.dispatchEvent(new Event('input'));

    // Fee display
    const fee = ASSET_FEES[type] ?? 1000;
    elements.caFeeValue!.textContent = `${fee} XNA`;
  }

  async function getDecryptedWif(): Promise<string | null> {
    const wallet = state.wallet as Record<string, unknown> | null;
    if (!wallet) return null;
    if (wallet.walletType === 'hardware') return null;
    if (wallet.privateKey) return wallet.privateKey as string;
    if (wallet.privateKeyEnc) {
      const pin = state.sessionPin;
      if (!pin) return null;
      try {
        return await NEURAI_UTILS.decryptTextWithPin(
          wallet.privateKeyEnc as Parameters<typeof NEURAI_UTILS.decryptTextWithPin>[0],
          pin
        );
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  async function getDecryptedPQSeedKey(): Promise<string | null> {
    const wallet = state.wallet as Record<string, unknown> | null;
    if (!wallet || wallet.walletType === 'hardware') return null;

    if (wallet.seedKey) return wallet.seedKey as string;
    if (wallet.seedKeyEnc) {
      const pin = state.sessionPin;
      if (!pin) return null;
      try {
        return await NEURAI_UTILS.decryptTextWithPin(
          wallet.seedKeyEnc as Parameters<typeof NEURAI_UTILS.decryptTextWithPin>[0],
          pin
        );
      } catch (_) {
        return null;
      }
    }

    let mnemonic = wallet.mnemonic as string || '';
    if (!mnemonic && wallet.mnemonicEnc) {
      const pin = state.sessionPin;
      if (!pin) return null;
      try {
        mnemonic = await NEURAI_UTILS.decryptTextWithPin(
          wallet.mnemonicEnc as Parameters<typeof NEURAI_UTILS.decryptTextWithPin>[0],
          pin
        );
      } catch (_) {
        return null;
      }
    }
    if (!mnemonic) return null;

    let passphrase = wallet.passphrase as string || '';
    if (!passphrase && wallet.passphraseEnc) {
      const pin = state.sessionPin;
      if (!pin) return null;
      try {
        passphrase = await NEURAI_UTILS.decryptTextWithPin(
          wallet.passphraseEnc as Parameters<typeof NEURAI_UTILS.decryptTextWithPin>[0],
          pin
        ) || '';
      } catch (_) {
        return null;
      }
    }

    try {
      // The seed is the same for the PQ v2 address and the old v1 one; the
      // label only picks the chain of the derivation path.
      const network = toKeyNetwork(isPQNetwork(wallet.network as string) ? wallet.network as string : 'xna-pq') as NeuraiKeyPQNetwork;
      const pqAddr = NeuraiKey.getPQAddress(network, mnemonic, 0, 0, passphrase || undefined);
      return pqAddr.seedKey;
    } catch (_) {
      return null;
    }
  }

  async function handleCreateAsset() {
    elements.caError!.textContent = '';
    elements.caError!.classList.add('hidden');
    // The button is only disabled; the modal is what reports progress.
    elements.caCreateBtn!.disabled = true;
    const isReissue = state.createAssetType === 'REISSUE';
    const prep = openTxConfirmPreparing(
      isReissue ? 'Confirm Reissue' : 'Confirm Asset Transaction',
      isReissue ? 4 : 4
    );
    startTiming('create asset');

    try {
      const wallet = state.wallet as Record<string, unknown> | null;
      if (!wallet || !wallet.address) throw new Error('No wallet loaded. Please unlock first.');

      const network = (wallet.network as string) || 'xna';
      const address = wallet.address as string;
      const rpc = buildRpcFn(network);

      const neuraiAssets = await createNeuraiAssetsClient(rpc, {
        network,
        addresses: ownAddresses(),
        changeAddress: address,
        toAddress: address,
      });
      markPhase('resolve NIP-040 marker');
      setConfirmProgress(prep, 'Selecting inputs and estimating the fee…');

      const type = state.createAssetType;
      let result: NeuraiAssetsBuildResult;

      if (type === 'ROOT') {
        const assetName = elements.caAssetName!.value.trim().toUpperCase();
        if (!assetName) throw new Error('Asset name is required.');
        result = await neuraiAssets.createRootAsset({
          assetName,
          quantity: Number(elements.caQuantity!.value) || 1,
          units: Number(elements.caUnits!.value) || 0,
          reissuable: elements.caReissuable!.checked,
          hasIpfs: !!elements.caIpfsHash!.value.trim(),
          ipfsHash: elements.caIpfsHash!.value.trim() || undefined,
        });
      } else if (type === 'SUB') {
        const parentOwnerToken = elements.caParentSelect!.value;
        if (!parentOwnerToken) throw new Error('Select a parent asset from the dropdown.');
        const parentName = parentOwnerToken.endsWith('!') ? parentOwnerToken.slice(0, -1) : parentOwnerToken;
        const subPart = elements.caSubName!.value.trim().toUpperCase();
        if (!subPart) throw new Error('Sub name is required.');
        const assetName = `${parentName}/${subPart}`;
        result = await neuraiAssets.createSubAsset({
          assetName,
          quantity: Number(elements.caQuantity!.value) || 1,
          units: Number(elements.caUnits!.value) || 0,
          reissuable: elements.caReissuable!.checked,
          hasIpfs: !!elements.caIpfsHash!.value.trim(),
          ipfsHash: elements.caIpfsHash!.value.trim() || undefined,
        });
      } else if (type === 'UNIQUE') {
        const parentOwnerToken = elements.caParentSelect!.value;
        if (!parentOwnerToken) throw new Error('Select a root asset from the dropdown.');
        const rootName = parentOwnerToken.endsWith('!') ? parentOwnerToken.slice(0, -1) : parentOwnerToken;
        const tag = elements.caTag!.value.trim().toUpperCase();
        if (!tag) throw new Error('NFT tag is required.');
        const ipfsHash = elements.caIpfsHash!.value.trim();
        result = await neuraiAssets.createUniqueAssets({
          rootName,
          assetTags: [tag],
          ...(ipfsHash ? { ipfsHashes: [ipfsHash] } : {}),
        });
      } else if (type === 'QUALIFIER') {
        const raw = elements.caAssetName!.value.trim().toUpperCase();
        if (!raw) throw new Error('Qualifier name is required.');
        const qualifierName = raw.startsWith('#') ? raw : `#${raw}`;
        result = await neuraiAssets.createQualifier({
          qualifierName,
          quantity: Number(elements.caQuantity!.value) || 1,
          hasIpfs: !!elements.caIpfsHash!.value.trim(),
          ipfsHash: elements.caIpfsHash!.value.trim() || undefined,
        });
      } else if (type === 'RESTRICTED') {
        const baseAssetName = elements.caRestrictedBaseSelect!.value.trim().toUpperCase();
        const rawVerifier = elements.caVerifier!.value.trim().toUpperCase();
        if (!baseAssetName) throw new Error('Select the base asset you want to convert to restricted.');
        if (!rawVerifier) throw new Error('Verifier string is required for restricted assets.');
        const assetName = `$${baseAssetName}`;
        // Auto-add # prefix to bare qualifier names (e.g. "KYC" → "#KYC", "KYC & ACCREDITED" → "#KYC & #ACCREDITED")
        const verifierString = rawVerifier.replace(/(?<!#)(?<![A-Z0-9_])([A-Z][A-Z0-9_]*)/g, '#$1');
        const linkedTagsRaw = await neuraiAssets
          .listTagsForAddress(address)
          .catch(() => rpc('listtagsforaddress', [address]).catch(() => []));
        const linkedTags = normalizeQualifierTags(linkedTagsRaw);
        const passesVerifier = evaluateVerifierAgainstTags(verifierString, linkedTags);
        if (!passesVerifier) {
          const detail = explainSimpleVerifierFailure(verifierString, linkedTags);
          throw new Error(
            `The active address does not satisfy the verifier "${verifierString}". `
            + `${detail ? `${detail}. ` : ''}`
            + `Assign the required tag(s) to ${address} before creating ${assetName}.`
          );
        }
        result = await neuraiAssets.createRestrictedAsset({
          assetName,
          quantity: Number(elements.caQuantity!.value) || 1,
          verifierString,
          units: Number(elements.caUnits!.value) || 0,
          reissuable: elements.caReissuable!.checked,
          hasIpfs: !!elements.caIpfsHash!.value.trim(),
          ipfsHash: elements.caIpfsHash!.value.trim() || undefined,
        });
      } else if (type === 'REISSUE') {
        const parentOwnerToken = elements.caParentSelect!.value;
        if (!parentOwnerToken) throw new Error('Select an asset from the dropdown.');
        const assetName = parentOwnerToken.endsWith('!') ? parentOwnerToken.slice(0, -1) : parentOwnerToken;
        const rawQty = elements.caQuantity!.value.trim();
        const addQty = Number(rawQty);
        if (!addQty || addQty <= 0) throw new Error('Additional quantity must be greater than 0.');
        const assetUnits = await resolveAssetUnits(rpc, assetName, 0);
        const fractionDigits = rawQty.includes('.') ? rawQty.split('.')[1]!.length : 0;
        if (fractionDigits > assetUnits) {
          throw new Error(
            `Asset ${assetName} has ${assetUnits} decimal${assetUnits === 1 ? '' : 's'}; quantity "${rawQty}" has ${fractionDigits}. Use at most ${assetUnits} decimal place${assetUnits === 1 ? '' : 's'}.`
          );
        }
        result = await neuraiAssets.reissueAsset({
          assetName,
          quantity: addQty,
          reissuable: elements.caReissuable!.checked,
          newIpfs: elements.caIpfsHash!.value.trim() || undefined,
        });
      } else {
        throw new Error('Unknown asset type: ' + type);
      }

      markPhase('build (UTXO selection + fee)');
      setConfirmProgress(prep, 'Signing…');

      // Sign the raw transaction
      const rpcUrl = rpcUrlFor(network);

      let signedHex = await signRawTx(result.rawTx, rpcUrl);
      markPhase('sign');
      if (isPQNetwork(network)) {
        const adjusted = await ensureAuthScriptAssetRelayFee(result, signedHex, address, rpcUrl, rpc, 'create-asset');
        result = adjusted.buildResult;
        signedHex = adjusted.signedHex;
        setConfirmProgress(prep, 'Checking the relay fee…');
        markPhase('check AuthScript relay fee');
      }

      // The user may have cancelled while it was building: the transaction
      // is signed but not broadcast, so it is enough not to offer it.
      if (!isPreparationCurrent(prep)) {
        markPhase('cancelled by the user');
        endTiming();
        elements.caCreateBtn!.disabled = false;
        return;
      }

      // Store signed TX and show confirm modal instead of broadcasting immediately
      state.pendingSignedTx = { hex: signedHex, rpcUrl, buildResult: result };
      showTxConfirmModal(result, signedHex);
      markPhase('paint the modal');
      endTiming();

    } catch (err) {
      markPhase('failure');
      endTiming();
      const cancelled = !isPreparationCurrent(prep);
      confirmPreparing.closeIfPreparing();
      elements.caCreateBtn!.disabled = false;
      elements.caCreateBtn!.textContent = isReissue ? 'Reissue Asset' : 'Create Asset';
      if (cancelled) return;
      const msg = (err as Error).message || 'Unknown error';
      elements.caError!.textContent = msg;
      elements.caError!.classList.remove('hidden');
    }
  }

  /**
   * The confirm modal, opened BEFORE the transaction exists.
   *
   * The only sign that anything was happening used to be the pressed button
   * reading "Creating…", which says neither where it is nor how much is left.
   * Now the very window the result will land in opens, with its final shape —
   * ghost rows the height of a real output — and a wave running across it.
   * When the transaction arrives only the content is replaced, so the window
   * neither appears out of nowhere nor changes size.
   *
   * The state machine lives in ./expanded/confirm-preparing so it can be
   * tested; what remains here is how each step maps to the DOM.
   */
  const confirmPreparing = createConfirmPreparing({
    showGhosts(rows: number) {
      const list = elements.caTxOutputsList!;
      list.innerHTML = '';
      for (let i = 0; i < rows; i += 1) {
        const row = document.createElement('div');
        row.className = 'ca-output-row ca-output-row--ghost';
        row.setAttribute('aria-hidden', 'true');
        const badge = document.createElement('div');
        badge.className = 'ca-ghost-bar ca-ghost-bar--tall';
        const body = document.createElement('div');
        const line = document.createElement('div');
        line.className = 'ca-ghost-bar';
        const sub = document.createElement('div');
        sub.className = 'ca-ghost-bar ca-ghost-bar--short';
        body.appendChild(line);
        body.appendChild(sub);
        const amount = document.createElement('div');
        amount.className = 'ca-ghost-bar ca-ghost-bar--tall';
        row.appendChild(badge);
        row.appendChild(body);
        row.appendChild(amount);
        list.appendChild(row);
      }
      // Nothing to show about the transaction yet.
      elements.caTxRawHex!.classList.add('hidden');
      elements.caTxDebugJson!.classList.add('hidden');
      elements.caTxConfirmError!.textContent = '';
      elements.caTxConfirmError!.classList.add('hidden');
    },
    setTitle(text: string) {
      const el = document.getElementById('caTxConfirmTitle');
      if (el) el.textContent = text;
    },
    setSubtitle(text: string) {
      if (elements.caTxConfirmSubtitle) elements.caTxConfirmSubtitle.textContent = text;
    },
    setStatus(text: string) {
      if (elements.caTxConfirmStatus) elements.caTxConfirmStatus.textContent = text;
    },
    toggleProgress(visible: boolean) {
      elements.caTxConfirmProgress?.classList.toggle('hidden', !visible);
      elements.caTxConfirmStatus?.classList.toggle('hidden', !visible);
    },
    togglePreparing(on: boolean) {
      elements.caTxConfirmModal!.querySelector('.ca-confirm-panel')
        ?.classList.toggle('is-preparing', on);
    },
    setBroadcastEnabled(on: boolean) {
      elements.caTxBroadcastBtn!.disabled = !on;
      if (on) elements.caTxBroadcastBtn!.textContent = 'Broadcast';
    },
    setModalVisible(visible: boolean) {
      elements.caTxConfirmModal!.classList.toggle('hidden', !visible);
    }
  });

  const openTxConfirmPreparing = (title: string, ghostRows = 4) =>
    confirmPreparing.open(title, ghostRows);
  const setConfirmProgress = (token: number, text: string) =>
    confirmPreparing.setProgress(token, text);
  const isPreparationCurrent = (token: number) => confirmPreparing.isCurrent(token);

  function showTxConfirmModal(buildResult: NeuraiAssetsBuildResult, signedHex: string) {
    // Build outputs display
    const list = elements.caTxOutputsList!;
    list.innerHTML = '';

    const outputs: Array<Record<string, unknown>> = Array.isArray(buildResult.outputs)
      ? buildResult.outputs as Array<Record<string, unknown>>
      : Object.entries(buildResult.outputs as Record<string, unknown>).map(([k, v]) => ({ [k]: v }));

    const walletAddress = String((state.wallet as Record<string, unknown>)?.address || '');

    outputs.forEach(outputObj => {
      const [addr, value] = Object.entries(outputObj)[0];
      const row = document.createElement('div');
      row.className = 'ca-output-row';

      let badgeClass = 'ca-output-badge--asset';
      let badgeLabel = 'Asset';
      let valueStr = '';

      const xnaText = amountText(value);
      if (xnaText !== null) {
        // XNA output — determine if burn, change-to-self or recipient
        if (isLikelyBurnAddress(addr)) {
          badgeClass = 'ca-output-badge--burn';
          badgeLabel = 'Burn';
        } else if (walletAddress && ownAddresses().includes(addr)) {
          badgeClass = 'ca-output-badge--change';
          badgeLabel = 'Change';
        } else {
          badgeClass = 'ca-output-badge--change';
          badgeLabel = 'Send';
        }
        valueStr = `${xnaText} XNA`;
      } else if (typeof value === 'object' && value !== null) {
        const v = value as Record<string, unknown>;
        if (v.transfer) {
          const assetName = Object.keys(v.transfer as Record<string, unknown>)[0] || '';
          const amount = (v.transfer as Record<string, unknown>)[assetName];
          const isSelf = walletAddress && ownAddresses().includes(addr);
          badgeClass = assetName.endsWith('!') ? 'ca-output-badge--owner' : 'ca-output-badge--asset';
          if (assetName.endsWith('!')) {
            badgeLabel = 'Owner token';
          } else {
            badgeLabel = isSelf ? 'Asset change' : 'Transfer';
          }
          valueStr = `${amount} ${assetName}`;
        } else if (v.issue) {
          const i = v.issue as Record<string, unknown>;
          badgeLabel = 'Issue';
          const units = Number(i.units ?? 0);
          const qty = Number(i.asset_quantity) / Math.pow(10, units);
          valueStr = `${i.asset_name} × ${qty}`;
        } else if (v.issue_unique) {
          badgeLabel = 'NFT';
          valueStr = String((v.issue_unique as Record<string, unknown>).root_name || '');
        } else if (v.issue_restricted) {
          badgeLabel = 'Restricted';
          valueStr = String((v.issue_restricted as Record<string, unknown>).asset_name || '');
        } else if (v.issue_qualifier) {
          badgeLabel = 'Qualifier';
          valueStr = String((v.issue_qualifier as Record<string, unknown>).asset_name || '');
        } else if (v.reissue) {
          badgeLabel = 'Reissue';
          valueStr = String((v.reissue as Record<string, unknown>).asset_name || '');
        } else {
          valueStr = JSON.stringify(value).slice(0, 60);
        }
      }

      row.replaceChildren(
        elem('span', { class: 'ca-output-badge ' + badgeClass }, badgeLabel),
        elem('span', { class: 'ca-output-addr' }, addr),
        elem('span', { class: 'ca-output-value' }, valueStr)
      );
      list.appendChild(row);
    });

    // Show miner fee row
    if (buildResult.fee != null) {
      const feeRow = document.createElement('div');
      feeRow.className = 'ca-output-row';
      feeRow.replaceChildren(
        elem('span', { class: 'ca-output-badge ca-output-badge--fee' }, 'Fee'),
        elem('span', { class: 'ca-output-addr' }, 'Miner fee (estimated)'),
        elem('span', { class: 'ca-output-value' }, Number(buildResult.fee).toFixed(8) + ' XNA')
      );
      list.appendChild(feeRow);
    }

    // Raw hex
    elements.caTxRawHex!.textContent = signedHex;
    elements.caTxRawHex!.classList.add('hidden');
    elements.caTxRawToggle!.textContent = ' Show raw hex';

    // Debug: outputs JSON + unsigned rawTx
    const debugData = {
      network: (state.wallet as Record<string, unknown>)?.network || '?',
      walletAddress: (state.wallet as Record<string, unknown>)?.address || '?',
      unsignedRawTx: buildResult.rawTx,
      fee: buildResult.fee,
      inputs: buildResult.inputs,
      outputs: buildResult.outputs,
    };
    elements.caTxDebugJson!.textContent = JSON.stringify(debugData, null, 2);
    elements.caTxDebugJson!.classList.add('hidden');

    elements.caTxConfirmError!.textContent = '';
    elements.caTxConfirmError!.classList.add('hidden');
    elements.caTxBroadcastBtn!.disabled = false;
    elements.caTxBroadcastBtn!.textContent = 'Broadcast';

    confirmPreparing.settle();
    elements.caTxConfirmModal!.classList.remove('hidden');
  }

  async function handleBroadcast() {
    const pending = state.pendingSignedTx;
    if (!pending) return;

    elements.caTxBroadcastBtn!.disabled = true;
    elements.caTxBroadcastBtn!.textContent = 'Broadcasting…';
    elements.caTxConfirmError!.classList.add('hidden');

    try {
      const explainReject = async (): Promise<string | null> => {
        try {
          const resp = await fetch(pending.rpcUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '1.0',
              id: 'testmempoolaccept-asset-tx',
              method: 'testmempoolaccept',
              params: [[pending.hex]]
            })
          });
          const text = await resp.text();
          if (!text) return null;
          const data = JSON.parse(text) as {
            result?: Array<{ allowed?: boolean; 'reject-reason'?: string; reject_reason?: string }>;
          };
          const first = data.result?.[0];
          if (!first) return null;
          if (first.allowed) return null;
          return first['reject-reason'] || first.reject_reason || null;
        } catch {
          return null;
        }
      };

      await assertChainOf(pending.rpcUrl, (state.wallet?.network as string) || 'xna');
      const broadcastResp = await fetch(pending.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '1.0', id: 'broadcast-asset-tx', method: 'sendrawtransaction',
          params: [pending.hex]
        })
      });
      const rawText = await broadcastResp.text();
      let broadcastData: {
        result?: string;
        error?: { message?: string; code?: number; data?: unknown } | string;
      } = {};

      if (rawText) {
        try {
          broadcastData = JSON.parse(rawText);
        } catch {
          if (!broadcastResp.ok) {
            throw new Error(rawText.trim() || `Broadcast failed (HTTP ${broadcastResp.status})`);
          }
        }
      }

      if (!broadcastResp.ok && !broadcastData.error) {
        throw new Error(`Broadcast failed (HTTP ${broadcastResp.status})`);
      }

      if (broadcastData.error) {
        const msg = typeof broadcastData.error === 'string'
          ? broadcastData.error
          : broadcastData.error.message || String(broadcastData.error.data || 'Broadcast failed');
        const rejectReason = await explainReject();
        const combinedMessage = rejectReason ? `${msg} (${rejectReason})` : msg;
        if (combinedMessage.includes('bad-txns-null-data-add-qualifier-when-already-assigned')) {
          const diagnostics = await buildTagRejectDiagnostics(pending.rpcUrl, pending.buildResult);
          throw new Error(
            `${combinedMessage}. The node reports the qualifier as already assigned, or a conflicting tag tx is still pending.`
            + `${diagnostics ? ` ${diagnostics}` : ''}`
          );
        }
        throw new Error(combinedMessage);
      }

      const txid = broadcastData.result || 'unknown';
      const pendingKind = pending.kind || 'asset-op';
      state.pendingSignedTx = null;
      elements.caTxConfirmModal!.classList.add('hidden');

      if (pendingKind === 'depin') {
        // The user is on the DEPIN tab: the result goes there, not to the
        // Assets card they are not looking at.
        if (elements.depinTxid) elements.depinTxid.textContent = txid;
        if (elements.depinTxExplorerLink) {
          const explorerUrl = resolveExplorerTxUrl(
            (state.wallet as Record<string, unknown>)?.network as string | undefined,
            txid,
            state.settings as WalletSettings | null
          );
          if (explorerUrl) {
            elements.depinTxExplorerLink.href = explorerUrl;
            elements.depinTxExplorerLink.classList.remove('hidden');
          } else {
            elements.depinTxExplorerLink.classList.add('hidden');
          }
        }
        elements.depinResult?.classList.remove('hidden');
        // The list does not reflect the transaction yet: it is in the
        // mempool, not mined. Reload anyway so the next Refresh is not the
        // first thing to show something different.
        depinSelection.clear();
        refreshDepinAssets().catch(() => { /* best-effort */ });
        if (depinSelectedAsset) selectDepinAsset(depinSelectedAsset).catch(() => { });
        updateDepinCardMode();
        refreshBalance().catch(() => { /* best-effort */ });
      } else if (pendingKind === 'send-xna' || pendingKind === 'send-asset') {
        // Render success inside the Send panel
        if (elements.sendTxid) elements.sendTxid.textContent = txid;
        if (elements.sendTxExplorerLink) {
          const explorerUrl = resolveExplorerTxUrl(
            (state.wallet as Record<string, unknown>)?.network as string | undefined,
            txid,
            state.settings as WalletSettings | null
          );
          if (explorerUrl) {
            elements.sendTxExplorerLink.href = explorerUrl;
            elements.sendTxExplorerLink.classList.remove('hidden');
          } else {
            elements.sendTxExplorerLink.classList.add('hidden');
          }
        }
        if (elements.sendResult) elements.sendResult.classList.remove('hidden');
        if (elements.sendSubmitBtn) elements.sendSubmitBtn.classList.add('hidden');
        // Refresh balances so the UI reflects the broadcast
        refreshBalance().catch(() => { /* best-effort */ });
      } else {
        elements.caTxid!.textContent = txid;
        elements.caResult!.classList.remove('hidden');
        if (state.cardMode === 'CREATE') {
          elements.caCreateBtn!.classList.add('hidden');
        } else {
          elements.cfApplyBtn!.classList.add('hidden');
        }
      }

    } catch (err) {
      const msg = (err as Error).message || 'Broadcast failed';
      elements.caTxConfirmError!.textContent = msg;
      elements.caTxConfirmError!.classList.remove('hidden');
      elements.caTxBroadcastBtn!.disabled = false;
      elements.caTxBroadcastBtn!.textContent = 'Broadcast';
    }
  }

  // Restrict input to allowed chars for each field type, auto-uppercase
  function bindAssetNameInput(
    input: HTMLInputElement,
    allowed: { test: (char: string) => boolean },  // chars to KEEP (single char test)
    prefix?: string   // fixed prefix like '#' or '$' (non-removable)
  ) {
    input.addEventListener('input', () => {
      const sel = input.selectionStart ?? input.value.length;
      let v = input.value.toUpperCase();
      // Keep only allowed chars (plus the prefix if present)
      const prefixPart = prefix && v.startsWith(prefix) ? prefix : (prefix ? prefix : '');
      const rest = v.slice(prefixPart.length);
      const cleaned = prefixPart + rest.split('').filter(c => allowed.test(c)).join('');
      if (cleaned !== input.value) {
        input.value = cleaned;
        const newSel = Math.min(sel, cleaned.length);
        input.setSelectionRange(newSel, newSel);
      }
    });
  }

  async function loadOwnerTokensIntoSelect() {
    const select = elements.caParentSelect!;
    const hint = elements.caParentSelectHint!;
    select.innerHTML = '<option value="">-- Select asset --</option>';
    hint.textContent = 'Loading…';
    elements.caLoadParentsBtn!.disabled = true;

    try {
      const wallet = state.wallet as Record<string, unknown> | null;
      if (!wallet?.address) { hint.textContent = 'No wallet loaded.'; return; }
      const network = (wallet.network as string) || 'xna';
      const address = wallet.address as string;
      const rpc = buildRpcFn(network);

      // listassetbalancesbyaddress returns {assetName: amount, ...}
      const balances = await rpc('listassetbalancesbyaddress', [address]) as Record<string, number> | null;
      // DEPIN assets are managed in their own tab: offering them here would
      // mean creating sub-DEPIN assets or reissuing them from a form that
      // does not know their rules (0 decimals, parent owner-token escort).
      const ownerTokens = balances
        ? Object.keys(balances).filter(name =>
            name.endsWith('!') && balances[name] > 0 && !name.startsWith('&'))
        : [];

      if (ownerTokens.length === 0) {
        hint.textContent = 'No owner tokens found. You need a ROOT asset first.';
      } else {
        ownerTokens.forEach(name => {
          const opt = document.createElement('option');
          opt.value = name;
          opt.textContent = name;
          select.appendChild(opt);
        });
        hint.textContent = `${ownerTokens.length} owner token${ownerTokens.length !== 1 ? 's' : ''} found`;
      }
    } catch (err) {
      hint.textContent = 'Failed to load: ' + (err as Error).message;
    } finally {
      elements.caLoadParentsBtn!.disabled = false;
    }
  }

  // ── Shared TX signing helper ────────────────────────────────────────────────

  async function signRawTx(rawTx: string, rpcUrl: string): Promise<string> {
    const wallet = state.wallet as Record<string, unknown>;
    if (wallet.walletType === 'connect') {
      return signRawTxWithConnect(rawTx, rpcUrl);
    }
    if (wallet.walletType === 'hardware') {
      if (!hwDevice || !hwDevice.connected) {
        throw new Error('Hardware wallet not connected. Reconnect it from the wallet view.');
      }
      const metadata = await ensureHardwareSigningMetadata({});
      if (!metadata.publicKey || !metadata.derivationPath || !metadata.masterFingerprint) {
        throw new Error('Hardware wallet metadata incomplete. Reconnect the device.');
      }
      const networkType = NEURAI_UTILS.toEsp32NetworkType(wallet.network as string);
      const txInputs = parseRawTransactionInputs(rawTx);
      const enrichedUtxos = await fetchRawTxForUtxos(txInputs, rpcUrl);

      // PQ (AuthScript / ML-DSA-44) wallets cannot be represented in a PSBT.
      // Sign the raw transaction directly via the device's `sign_tx` action.
      if (isPQNetwork(wallet.network as string)) {
        const feeSatsPq = calculateRawTransactionFeeSats(rawTx, enrichedUtxos);
        const pqDisplay = feeSatsPq !== null
          ? { feeAmount: formatSatoshisToXna(feeSatsPq), baseCurrency: 'XNA' }
          : undefined;
        const pqInputs = enrichedUtxos.map((utxo, index) => {
          const prevout = utxo.rawTxHex ? parseRawTransactionOutputs(utxo.rawTxHex)[Number(utxo.vout)] : undefined;
          return {
            index,
            amount: prevout ? Number(prevout.value) : 0,
            ...(prevout ? { script_pub_key: prevout.scriptHex } : {})
          };
        });
        const pqResult = await hwDevice.signPqRawTransaction({
          txHex: rawTx,
          inputs: pqInputs,
          display: pqDisplay
        });
        return pqResult.txHex;
      }

      const psbtBase64 = NeuraiSignESP32.buildPSBTFromRawTransaction({
        network: networkType,
        rawUnsignedTransaction: rawTx,
        inputs: enrichedUtxos.map(utxo => ({
          txid: utxo.txid,
          vout: utxo.vout,
          sequence: utxo.sequence,
          rawTxHex: utxo.rawTxHex ?? undefined,
          masterFingerprint: metadata.masterFingerprint,
          derivationPath: metadata.derivationPath,
          pubkey: metadata.publicKey,
          sighashType: 1,
        })),
      });
      const feeSats = calculateRawTransactionFeeSats(rawTx, enrichedUtxos);
      const signingDisplay = feeSats !== null
        ? { feeAmount: formatSatoshisToXna(feeSats), baseCurrency: 'XNA' }
        : undefined;
      await checkPayoutFirmware(hwDevice, enrichedUtxos);
      const signResult = await hwDevice.signPsbt(psbtBase64, signingDisplay);
      const finalized = NeuraiSignESP32.finalizeSignedPSBT(psbtBase64, signResult.psbt, networkType);
      return finalized.txHex;
    } else {
      // Software wallet: sign locally via @neuraiproject/neurai-sign-transaction.
      // The RPC is only used to resolve prevouts (getrawtransaction), never to sign.
      const network = (wallet.network as string) || 'xna';
      const isAuthScriptPQWallet = isPQNetwork(network);

      // Resolve key material (same for legacy and PQ; differs only in shape).
      let privateKeys: Record<string, string | { seedKey: string }>;
      if (isAuthScriptPQWallet) {
        const seedKey = await getDecryptedPQSeedKey();
        if (!seedKey) {
          logAuthScriptDebug('warn', '[sign-raw-tx] Missing AuthScript PQ signing material', {
            network,
            hasSeedKey: !!wallet.seedKey,
            hasSeedKeyEnc: !!wallet.seedKeyEnc,
            hasMnemonic: !!wallet.mnemonic,
            hasMnemonicEnc: !!wallet.mnemonicEnc,
            hasPassphrase: !!wallet.passphrase,
            hasPassphraseEnc: !!wallet.passphraseEnc,
            hasSessionPin: !!state.sessionPin,
            walletType: wallet.walletType || 'software',
            address: wallet.address || null
          });
          throw new Error('Unable to access AuthScript PQ wallet key. Make sure the wallet is unlocked.');
        }
        privateKeys = { [String(wallet.address || '')]: { seedKey } };
      } else {
        const wif = await getDecryptedWif();
        if (!wif) throw new Error('Unable to access private key. Make sure the wallet is unlocked.');
        privateKeys = { [String(wallet.address || '')]: wif };
      }

      // Resolve prevouts via RPC, identical for both key types.
      const txInputs = parseRawTransactionInputs(rawTx);
      const enrichedUtxos = await fetchRawTxForUtxos(txInputs, rpcUrl);
      const signTxUtxos = enrichedUtxos.map((utxo) => {
        const prevout = getPrevoutDetailsFromRawTx(utxo.rawTxHex, Number(utxo.vout));
        if (!prevout) {
          throw new Error(`Unable to load prevout data for ${utxo.txid}:${utxo.vout}`);
        }
        return {
          address: String(wallet.address || ''),
          assetName: 'XNA',
          txid: utxo.txid,
          outputIndex: Number(utxo.vout),
          script: prevout.scriptHex,
          satoshis: prevout.satoshis,
          value: prevout.satoshis
        };
      });

      try {
        if (isAuthScriptPQWallet) {
          logAuthScriptDebug('warn', '[sign-raw-tx][authscript-sign] Prepared AuthScript PQ signing inputs', {
            network,
            address: String(wallet.address || ''),
            inputCount: signTxUtxos.length,
            inputs: signTxUtxos.map((input) => ({
              txid: input.txid,
              vout: input.outputIndex,
              satoshis: input.satoshis,
              scriptHex: input.script
            }))
          });
        }
        return NeuraiSignTransaction.sign(
          toKeyNetwork(network) as NeuraiSignTransactionNetwork,
          rawTx,
          signTxUtxos,
          privateKeys,
          // The library logs every step (sighashes included) unless told not to.
          { debug: false }
        );
      } catch (error) {
        if (isAuthScriptPQWallet) {
          logAuthScriptDebug('error', '[sign-raw-tx][authscript-sign] Local AuthScript PQ signing failed', {
            network,
            address: String(wallet.address || ''),
            inputCount: signTxUtxos.length,
            inputs: signTxUtxos.map((input) => ({
              txid: input.txid,
              vout: input.outputIndex,
              satoshis: input.satoshis,
              scriptHex: input.script
            })),
            error: error instanceof Error ? error.message : String(error)
          });
        }
        throw error;
      }
    }
  }

  /**
   * NeuraiWallet signs over Neurai Connect: the background opens the signing
   * window, which sends the transaction as a PSBT. Every input is this
   * account's (the extension built the transaction from its UTXOs).
   */
  async function signRawTxWithConnect(rawTx: string, rpcUrl: string): Promise<string> {
    const wallet = state.wallet as Record<string, unknown>;
    if (!connectSignsTransactions(wallet)) {
      throw new Error('This NeuraiWallet account cannot sign transactions over Neurai Connect.');
    }
    const txInputs = parseRawTransactionInputs(rawTx);
    const enriched = await fetchRawTxForUtxos(txInputs, rpcUrl);
    // The phone signs each input with the key of the address that owns it,
    // which with a shared account key can be any of its addresses.
    const addresses = ownAddresses();
    const owners = new Map<string, string>();
    if (addresses.length > 1) {
      const owned = await fetchSendUtxos(buildRpcFn(String(wallet.network || 'xna')), addresses);
      for (const utxo of owned) owners.set(`${utxo.txid}:${utxo.outputIndex}`, utxo.address);
    }
    const utxos = enriched.map((utxo) => {
      const prevout = getPrevoutDetailsFromRawTx(utxo.rawTxHex, Number(utxo.vout));
      if (!prevout) throw new Error(`Unable to load prevout data for ${utxo.txid}:${utxo.vout}`);
      const address = addresses.length > 1 ? owners.get(`${utxo.txid}:${utxo.vout}`) : addresses[0];
      if (!address) throw new Error(`Input ${utxo.txid}:${utxo.vout} is not an unspent output of this account.`);
      return { txid: utxo.txid, vout: Number(utxo.vout), scriptPubKey: prevout.scriptHex, amount: prevout.satoshis / 1e8, address };
    });
    const response = await chrome.runtime.sendMessage({
      type: C.MSG.SIGN_RAW_TX,
      txHex: rawTx,
      utxos,
      sighashType: 'ALL'
    }) as { success?: boolean; signedTxHex?: string; error?: string } | undefined;
    if (!response || response.error || !response.signedTxHex) {
      throw new Error(response?.error || 'NeuraiWallet did not sign the transaction.');
    }
    return response.signedTxHex;
  }

  // ── Configure Asset panel ───────────────────────────────────────────────────

  function updateCardMode(mode: 'CREATE' | 'CONFIGURE') {
    state.cardMode = mode;
    elements.assetModeToggle!.querySelectorAll('.asset-mode-btn').forEach(btn => {
      btn.classList.toggle('active', (btn as HTMLElement).dataset.mode === mode);
    });
    const isCreate = mode === 'CREATE';
    elements.createAssetPanel!.classList.toggle('hidden', !isCreate);
    elements.configureAssetPanel!.classList.toggle('hidden', isCreate);
    elements.caCardTitle!.textContent = isCreate ? 'Create Asset' : 'Configure Asset';
    // DEPIN assets are created and managed in their own tab.
    elements.caCardCopy!.textContent = isCreate
      ? 'Issue new tokens and NFTs on the Neurai network.'
      : 'Manage existing assets — tag addresses, reissue or freeze.';
    elements.caResult!.classList.add('hidden');
    if (mode === 'CONFIGURE') {
      loadOwnerTokensIntoCfSelect();
    }
  }

  function updateConfigureAssetUI() {
    const type = state.configAssetType;
    const isTag = type === 'TAG';
    const isUntag = type === 'UNTAG';
    const isReissueRestricted = type === 'REISSUE_RESTRICTED';
    const isFreeze = type === 'FREEZE';
    const isUnfreeze = type === 'UNFREEZE';
    const needsQualifier = isTag || isUntag;
    const needsAddresses = isTag || isUntag || isFreeze || isUnfreeze;
    const needsGlobal = isFreeze || isUnfreeze;
    const isGlobal = elements.cfGlobal!.checked;

    elements.cfTypeTabs!.querySelectorAll('.asset-type-tab').forEach(btn => {
      btn.classList.toggle('active', (btn as HTMLElement).dataset.type === type);
    });

    elements.cfOwnerTokenLabel!.textContent = needsQualifier ? 'Qualifier' : 'Restricted Asset';

    const showsHolders = needsGlobal && !isGlobal;
    elements.cfHoldersGroup!.classList.toggle('hidden', !showsHolders);
    elements.cfAddressesGroup!.classList.toggle('hidden', !needsAddresses || (needsGlobal && isGlobal));
    // With the list in front of you, the textarea becomes for whatever does
    // not appear in it: an address that holds no tokens yet, for instance.
    elements.cfAddressesLabel!.textContent = showsHolders ? 'Additional addresses' : 'Addresses';
    elements.cfAddressesHint!.textContent = showsHolders
      ? 'Optional — one per line, for addresses not listed above'
      : 'One Neurai address per line';
    if (showsHolders) renderHolders();
    elements.cfGlobalGroup!.classList.toggle('hidden', !needsGlobal);
    elements.cfQuantityGroup!.classList.toggle('hidden', !isReissueRestricted);
    elements.cfChangeVerifierGroup!.classList.toggle('hidden', !isReissueRestricted);
    elements.cfNewVerifierGroup!.classList.toggle('hidden', !isReissueRestricted || !elements.cfChangeVerifier!.checked);
    elements.cfReissuableGroup!.classList.toggle('hidden', !isReissueRestricted);
    elements.cfNewIpfsGroup!.classList.toggle('hidden', !isReissueRestricted);
    elements.cfFeeRow!.classList.toggle('hidden', !isReissueRestricted);

    if (isTag) elements.cfApplyBtn!.textContent = 'Tag Addresses';
    else if (isUntag) elements.cfApplyBtn!.textContent = 'Untag Addresses';
    else if (isReissueRestricted) elements.cfApplyBtn!.textContent = 'Reissue Asset';
    else if (isFreeze) elements.cfApplyBtn!.textContent = isGlobal ? 'Freeze Globally' : 'Freeze Addresses';
    else if (isUnfreeze) elements.cfApplyBtn!.textContent = isGlobal ? 'Unfreeze Globally' : 'Unfreeze Addresses';
  }

  /**
   * The holder list of the selected restricted asset.
   *
   * Kept raw and re-rendered on tab change: the same data serves Freeze and
   * Unfreeze, only what can be selected changes.
   */
  let cfHolders: HolderListing | null = null;
  let cfHoldersAsset = '';
  const cfHolderSelection = new Set<string>();

  function cfFreezeMode(): FreezeMode {
    return state.configAssetType === 'UNFREEZE' ? 'UNFREEZE' : 'FREEZE';
  }

  /** Readable amount; the node returns the value already scaled. */
  function formatHolderQuantity(quantity: number): string {
    if (!Number.isFinite(quantity)) return '—';
    return quantity.toLocaleString(undefined, { maximumFractionDigits: 8 });
  }

  function renderHolders(): void {
    const list = elements.cfHoldersList!;
    const hint = elements.cfHoldersHint!;
    const banner = elements.cfHoldersBanner!;
    list.innerHTML = '';
    banner.classList.add('hidden');

    if (!cfHolders) {
      list.innerHTML = '<div class="cf-holders-empty">Select an asset to see who holds it.</div>';
      hint.textContent = '';
      return;
    }

    const mode = cfFreezeMode();
    const { holders, total, truncated, globallyFrozen } = cfHolders;

    if (globallyFrozen) {
      banner.textContent =
        'This asset is frozen globally. Per-address freezes stay recorded, but ' +
        'no transfer is possible until it is unfrozen globally.';
      banner.classList.remove('hidden');
    }

    if (holders.length === 0) {
      list.innerHTML = '<div class="cf-holders-empty">No address holds this asset yet.</div>';
      hint.textContent = '';
      return;
    }

    // A selection that no longer applies drops itself: switching from Freeze
    // to Unfreeze makes the selected addresses stop being the candidates.
    const stillValid = pruneSelection(cfHolderSelection, holders, mode);
    cfHolderSelection.clear();
    stillValid.forEach(address => cfHolderSelection.add(address));

    toHolderRows(holders, mode, formatHolderQuantity).forEach(rowModel => {
      const row = document.createElement('label');
      row.className = 'cf-holder-row' + (rowModel.selectable ? '' : ' cf-holder-row--blocked');

      const box = document.createElement('input');
      box.type = 'checkbox';
      box.disabled = !rowModel.selectable;
      box.checked = cfHolderSelection.has(rowModel.address);
      box.addEventListener('change', () => {
        if (box.checked) cfHolderSelection.add(rowModel.address);
        else cfHolderSelection.delete(rowModel.address);
        updateHoldersHint();
      });

      const addr = document.createElement('span');
      addr.className = 'cf-holder-addr';
      addr.textContent = rowModel.address;

      const qty = document.createElement('span');
      qty.className = 'cf-holder-qty';
      qty.textContent = rowModel.quantityText;

      const badge = document.createElement('span');
      badge.className = `cf-holder-state cf-holder-state--${rowModel.stateKind}`;
      badge.textContent = rowModel.stateText;
      badge.title = rowModel.stateTitle;

      row.appendChild(box);
      row.appendChild(addr);
      row.appendChild(qty);
      row.appendChild(badge);
      list.appendChild(row);
    });

    const availableCount = selectableAddresses(holders, mode).length;
    elements.cfHoldersSelectAll!.disabled = availableCount === 0;
    hint.textContent = truncated
      ? `Showing the ${holders.length} largest of ${total} holders — ${availableCount} available to ${mode.toLowerCase()}.`
      : `${total} holder${total === 1 ? '' : 's'} — ${availableCount} available to ${mode.toLowerCase()}.`;
    updateHoldersHint();
  }

  function updateHoldersHint(): void {
    const label = elements.cfHoldersLabel!;
    const picked = cfHolderSelection.size;
    label.textContent = picked > 0
      ? `Holders of this asset — ${picked} selected`
      : 'Holders of this asset';
  }

  /**
   * Fetches the holders of the selected asset. One lookup per address for
   * the freeze state, with a cap on simultaneous ones: against a remote proxy
   * firing them all at once is as bad as running them in sequence.
   */
  async function loadHoldersForSelectedAsset(): Promise<void> {
    const type = state.configAssetType;
    if (type !== 'FREEZE' && type !== 'UNFREEZE') return;

    const assetName = (elements.cfOwnerTokenSelect!.value || '').trim();
    if (!assetName) {
      cfHolders = null;
      cfHoldersAsset = '';
      cfHolderSelection.clear();
      renderHolders();
      return;
    }

    const wallet = state.wallet as Record<string, unknown> | null;
    if (!wallet?.address) return;

    if (assetName !== cfHoldersAsset) cfHolderSelection.clear();
    cfHoldersAsset = assetName;

    elements.cfHoldersRefreshBtn!.disabled = true;
    elements.cfHoldersList!.innerHTML =
      '<div class="cf-holders-empty">Asking the node who holds this asset…</div>';
    elements.cfHoldersHint!.textContent = '';

    try {
      const rpc = buildRpcFn((wallet.network as string) || 'xna');
      const listing = await loadHolders(rpc, assetName);
      // The selection may have changed while loading: do not clobber it.
      if ((elements.cfOwnerTokenSelect!.value || '').trim() !== assetName) return;
      cfHolders = listing;
      renderHolders();
    } catch (err) {
      cfHolders = null;
      elements.cfHoldersList!.innerHTML = '';
      const msg = document.createElement('div');
      msg.className = 'cf-holders-empty';
      msg.textContent =
        'Could not read the holders: ' + ((err as Error).message || 'unknown error') +
        '. You can still type the addresses below.';
      elements.cfHoldersList!.appendChild(msg);
    } finally {
      elements.cfHoldersRefreshBtn!.disabled = false;
    }
  }

  /** Addresses for freeze/unfreeze: the selected ones plus the typed ones. */
  function collectFreezeAddresses(): string[] {
    const typed = parseUniqueAddresses(elements.cfAddresses!.value || '');
    const merged = new Set<string>(cfHolderSelection);
    typed.forEach(address => merged.add(address));
    return [...merged];
  }

  async function loadOwnerTokensIntoCfSelect() {
    const type = state.configAssetType;
    const needsQualifier = type === 'TAG' || type === 'UNTAG';
    const select = elements.cfOwnerTokenSelect!;
    const hint = elements.cfOwnerTokenHint!;
    // Freeze and Unfreeze offer the same assets: on tab change there is no
    // point resetting the dropdown to "-- Select asset --" and forcing a
    // re-pick of what was already picked.
    const previous = select.value;
    select.innerHTML = '<option value="">-- Select asset --</option>';
    hint.textContent = 'Loading…';
    elements.cfLoadTokensBtn!.disabled = true;

    try {
      const wallet = state.wallet as Record<string, unknown> | null;
      if (!wallet?.address) { hint.textContent = 'No wallet loaded.'; return; }
      const network = (wallet.network as string) || 'xna';
      const address = wallet.address as string;
      const rpc = buildRpcFn(network);

      let selectableAssets: string[] = [];

      const balances = await rpc('listassetbalancesbyaddress', [address]) as Record<string, number> | null;
      if (needsQualifier) {
        // Tag/untag spends the qualifier asset itself (#KYC), not #KYC!
        selectableAssets = balances
          ? Object.keys(balances).filter(name => name.startsWith('#') && !name.endsWith('!') && balances[name] > 0)
          : [];
      } else {
        // Restricted operations are driven by the restricted asset name ($TOKEN),
        // but control is proven with the owner token TOKEN!.
        //
        // Only ROOT assets have a restricted counterpart, and holding
        // `NAME!` does not imply having issued `$NAME`. This used to prefix
        // `$` to any owner token: a DEPIN `&TOKIO!` gave `$&TOKIO`, which the
        // node rejects as an invalid name, and the dropdown offered
        // impossible assets that then showed no holders at all.
        const candidates = restrictedCandidates(balances);
        selectableAssets = candidates.length > 0
          ? await keepExistingAssets(rpc, candidates)
          : [];
      }

      selectableAssets = [...new Set(selectableAssets)].sort();

      if (selectableAssets.length === 0) {
        hint.textContent = needsQualifier
          ? 'No qualifier assets found (#NAME). Create a qualifier first.'
          : 'No restricted assets ($NAME) you can manage. Freezing applies to ' +
            'restricted assets only — not to root, sub, unique or DePIN assets.';
      } else {
        selectableAssets.forEach(name => {
          const opt = document.createElement('option');
          opt.value = name;
          opt.textContent = name;
          select.appendChild(opt);
        });
        hint.textContent = `${selectableAssets.length} asset${selectableAssets.length !== 1 ? 's' : ''} found`;
        if (previous && selectableAssets.includes(previous)) select.value = previous;
      }
    } catch (err) {
      hint.textContent = 'Failed to load: ' + (err as Error).message;
    } finally {
      elements.cfLoadTokensBtn!.disabled = false;
      syncHoldersWithSelection();
    }
  }

  /**
   * Brings the holder list up to date after reloading the dropdown.
   *
   * If the same asset is still selected it is re-rendered without querying
   * anything: the data is the same and only what can be selected changes.
   * Each load costs one lookup per address, so repeating it on a tab change
   * would be expensive and pointless.
   */
  function syncHoldersWithSelection(): void {
    const type = state.configAssetType;
    if (type !== 'FREEZE' && type !== 'UNFREEZE') return;
    const selected = (elements.cfOwnerTokenSelect!.value || '').trim();
    if (selected && selected === cfHoldersAsset && cfHolders) {
      renderHolders();
      return;
    }
    loadHoldersForSelectedAsset();
  }

  async function handleConfigureAsset() {
    elements.cfError!.textContent = '';
    elements.cfError!.classList.add('hidden');
    // Same treatment as create and send: the button is disabled and the
    // confirm modal opens right away, instead of leaving it on "Processing…".
    elements.cfApplyBtn!.disabled = true;
    const origText = elements.cfApplyBtn!.textContent || 'Apply';
    const prep = openTxConfirmPreparing('Confirm Asset Operation', 3);

    try {
      const wallet = state.wallet as Record<string, unknown> | null;
      if (!wallet || !wallet.address) throw new Error('No wallet loaded. Please unlock first.');
      const network = (wallet.network as string) || 'xna';
      const address = wallet.address as string;
      const rpc = buildRpcFn(network);
      const neuraiAssets = await createNeuraiAssetsClient(rpc, {
        network,
        addresses: ownAddresses(),
        changeAddress: address,
        toAddress: address,
      });

      const type = state.configAssetType;
      const selectedAsset = elements.cfOwnerTokenSelect!.value;
      if (!selectedAsset) throw new Error('Select an asset from the dropdown.');
      const tokenName = selectedAsset;

      let result: NeuraiAssetsBuildResult;

      if (type === 'TAG' || type === 'UNTAG') {
        const rawAddresses = elements.cfAddresses!.value.trim();
        if (!rawAddresses) throw new Error('Enter at least one address.');
        const addresses = parseUniqueAddresses(rawAddresses);
        if (addresses.length > 10) {
          throw new Error('TAG/UNTAG supports at most 10 addresses per transaction.');
        }
        const tagChecks = await Promise.all(
          addresses.map(async target => {
            try {
              const hasTag = await checkQualifierAssigned(neuraiAssets, rpc, target, tokenName);
              return { target, skipPrecheck: false, hasTag };
            } catch (_) {
              // RPC precheck failed (may happen with AuthScript addresses) — skip gracefully
              return { target, skipPrecheck: true, hasTag: false };
            }
          })
        );
        if (type === 'TAG') {
          const alreadyTagged = tagChecks.filter(item => !item.skipPrecheck && item.hasTag).map(item => item.target);
          if (alreadyTagged.length > 0) {
            throw new Error(
              `These addresses already have ${tokenName}: ${alreadyTagged.join(', ')}`
            );
          }
          logAssetDebug('warn', '[configure-asset][tag] Building qualifier TAG transaction', {
            network,
            walletAddress: address,
            qualifierName: tokenName,
            targetAddresses: addresses
          });
          result = await neuraiAssets.tagAddresses({ qualifierName: tokenName, addresses });
          await logBuiltAssetTransaction(rpc, '[configure-asset][tag] Built TAG transaction', result, {
            network,
            walletAddress: address,
            qualifierName: tokenName,
            targetAddresses: addresses,
            skippedPrecheckAddresses: tagChecks.filter((item) => item.skipPrecheck).map((item) => item.target)
          });
        } else {
          const missingTag = tagChecks.filter(item => !item.skipPrecheck && !item.hasTag).map(item => item.target);
          if (missingTag.length > 0) {
            throw new Error(
              `These addresses do not have ${tokenName}: ${missingTag.join(', ')}`
            );
          }
          logAssetDebug('warn', '[configure-asset][tag] Building qualifier UNTAG transaction', {
            network,
            walletAddress: address,
            qualifierName: tokenName,
            targetAddresses: addresses
          });
          result = await neuraiAssets.untagAddresses({ qualifierName: tokenName, addresses });
          await logBuiltAssetTransaction(rpc, '[configure-asset][tag] Built UNTAG transaction', result, {
            network,
            walletAddress: address,
            qualifierName: tokenName,
            targetAddresses: addresses,
            skippedPrecheckAddresses: tagChecks.filter((item) => item.skipPrecheck).map((item) => item.target)
          });
        }
      } else if (type === 'REISSUE_RESTRICTED') {
        const rawQty = elements.cfQuantity!.value.trim();
        const qty = Number(rawQty);
        if (!qty || qty <= 0) throw new Error('Additional quantity must be greater than 0.');
        const assetUnits = await resolveAssetUnits(rpc, tokenName, 0);
        const fractionDigits = rawQty.includes('.') ? rawQty.split('.')[1]!.length : 0;
        if (fractionDigits > assetUnits) {
          throw new Error(
            `Asset ${tokenName} has ${assetUnits} decimal${assetUnits === 1 ? '' : 's'}; quantity "${rawQty}" has ${fractionDigits}. Use at most ${assetUnits} decimal place${assetUnits === 1 ? '' : 's'}.`
          );
        }
        const changeVerifier = elements.cfChangeVerifier!.checked;
        result = await neuraiAssets.reissueRestrictedAsset({
          assetName: tokenName,
          quantity: qty,
          changeVerifier,
          newVerifier: changeVerifier ? elements.cfNewVerifier!.value.trim().toUpperCase().replace(/(?<!#)(?<![A-Z0-9_])([A-Z][A-Z0-9_]*)/g, '#$1') : undefined,
          reissuable: elements.cfReissuable!.checked,
          newIpfs: elements.cfNewIpfs!.value.trim() || undefined,
        });
      } else if (type === 'FREEZE' || type === 'UNFREEZE') {
        const isGlobal = elements.cfGlobal!.checked;
        if (isGlobal) {
          result = type === 'FREEZE'
            ? await neuraiAssets.freezeAssetGlobally({ assetName: tokenName })
            : await neuraiAssets.unfreezeAssetGlobally({ assetName: tokenName });
        } else {
          const addresses = collectFreezeAddresses();
          if (addresses.length === 0) {
            throw new Error(
              'Select at least one address from the list, type one below, or enable global mode.'
            );
          }
          result = type === 'FREEZE'
            ? await neuraiAssets.freezeAddresses({ assetName: tokenName, addresses })
            : await neuraiAssets.unfreezeAddresses({ assetName: tokenName, addresses });
        }
      } else {
        throw new Error('Unknown configure type: ' + type);
      }

      const rpcUrl = rpcUrlFor(network);

      setConfirmProgress(prep, 'Signing…');
      let signedHex = await signRawTx(result.rawTx, rpcUrl);
      if (isPQNetwork(network)) {
        setConfirmProgress(prep, 'Checking the relay fee…');
        const adjusted = await ensureAuthScriptAssetRelayFee(result, signedHex, address, rpcUrl, rpc, 'configure-asset');
        result = adjusted.buildResult;
        signedHex = adjusted.signedHex;
      }
      // Cancelada mientras se preparaba: firmada, no difundida, no se ofrece.
      if (!isPreparationCurrent(prep)) return;
      state.pendingSignedTx = { hex: signedHex, rpcUrl, buildResult: result };
      showTxConfirmModal(result, signedHex);

    } catch (err) {
      const cancelled = !isPreparationCurrent(prep);
      confirmPreparing.closeIfPreparing();
      if (cancelled) return;
      elements.cfError!.textContent = (err as Error).message || 'Unknown error';
      elements.cfError!.classList.remove('hidden');
    } finally {
      elements.cfApplyBtn!.disabled = false;
      elements.cfApplyBtn!.textContent = origText;
    }
  }

  /**
   * Builds, signs and offers a DEPIN operation.
   *
   * It shares exactly the same path as create asset and send: the
   * neurai-assets client with the marker already resolved, the confirm modal
   * that opens before the transaction exists, and `handleBroadcast`. The only
   * thing of its own is which library method gets called.
   */
  async function runDepinOperation(
    title: string,
    ghostRows: number,
    errorEl: HTMLElement,
    button: HTMLButtonElement,
    run: (assets: NeuraiAssets) => Promise<NeuraiAssetsBuildResult>
  ): Promise<void> {
    errorEl.textContent = '';
    errorEl.classList.add('hidden');
    button.disabled = true;
    const prep = openTxConfirmPreparing(title, ghostRows);

    try {
      const wallet = state.wallet as Record<string, unknown> | null;
      if (!wallet?.address) throw new Error('No wallet loaded. Please unlock first.');
      if (isAddonLocked()) throw new Error('Wallet is locked. Unlock first.');

      const network = depinNetwork();
      if (!supportsDepin(network)) {
        throw new Error('DePIN assets are not available on this network yet.');
      }
      const address = wallet.address as string;
      const rpc = buildRpcFn(network);

      const neuraiAssets = await createNeuraiAssetsClient(rpc, {
        network,
        addresses: ownAddresses(),
        changeAddress: address,
        toAddress: address
      });

      setConfirmProgress(prep, 'Selecting inputs and estimating the fee…');
      let result = await run(neuraiAssets);

      const rpcUrl = rpcUrlFor(network);

      setConfirmProgress(prep, 'Signing…');
      let signedHex = await signRawTx(result.rawTx, rpcUrl);

      if (isPQNetwork(network)) {
        setConfirmProgress(prep, 'Checking the relay fee…');
        const adjusted = await ensureAuthScriptAssetRelayFee(
          result, signedHex, address, rpcUrl, rpc, 'depin');
        result = adjusted.buildResult;
        signedHex = adjusted.signedHex;
      }

      button.disabled = false;
      if (!isPreparationCurrent(prep)) return;

      state.pendingSignedTx = { hex: signedHex, rpcUrl, buildResult: result, kind: 'depin' };
      showTxConfirmModal(result, signedHex);
    } catch (err) {
      const cancelled = !isPreparationCurrent(prep);
      confirmPreparing.closeIfPreparing();
      button.disabled = false;
      if (cancelled) return;
      errorEl.textContent = (err as Error).message || 'Unknown error';
      errorEl.classList.remove('hidden');
    }
  }

  /** Block, unblock or renounce, depending on the asset and the mode. */
  async function handleDepinDeviceAction(): Promise<void> {
    const asset = depinAssets.find(a => a.name === depinSelectedAsset);
    if (!asset) return;

    // Without the owner token the only option is renouncing your own, which
    // needs no selection.
    if (!asset.owned) {
      await runDepinOperation(
        'Confirm DePIN Renounce', 3,
        elements.depinDevicesError!, elements.depinApplyBtn!,
        assets => assets.selfRevokeDepin({ assetName: asset.name })
      );
      return;
    }

    const addresses = [...depinSelection];
    const reason = blockingReasonForFreeze(addresses, depinWalletAddress());
    if (reason) {
      elements.depinDevicesError!.textContent = reason;
      elements.depinDevicesError!.classList.remove('hidden');
      return;
    }

    const freeze = depinMode === 'FREEZE';
    await runDepinOperation(
      freeze ? 'Confirm Device Block' : 'Confirm Device Unblock',
      Math.min(addresses.length + 2, 6),
      elements.depinDevicesError!, elements.depinApplyBtn!,
      assets => freeze
        ? assets.freezeAddresses({ assetName: asset.name, addresses })
        : assets.unfreezeAddresses({ assetName: asset.name, addresses })
    );
  }

  /** Hand units of the asset to a device. */
  async function handleDepinAssign(): Promise<void> {
    const asset = depinAssets.find(a => a.name === depinSelectedAsset);
    if (!asset) return;

    const address = (elements.depinAssignAddress!.value || '').trim();
    const amount = Number(elements.depinAssignAmount!.value);
    const fail = (message: string) => {
      elements.depinAssignError!.textContent = message;
      elements.depinAssignError!.classList.remove('hidden');
    };

    if (!address) return fail('Enter the device address.');
    if (address === depinWalletAddress()) {
      return fail('That is this wallet\'s own address; pick the device you want to assign to.');
    }
    if (!Number.isFinite(amount) || amount <= 0) return fail('Amount must be greater than 0.');
    if (!Number.isInteger(amount)) return fail('DePIN assets have no decimals: use a whole number.');
    if (amount > asset.amount) {
      return fail(`This wallet holds ${asset.amount} ${asset.name}; cannot assign ${amount}.`);
    }

    await runDepinOperation(
      'Confirm Device Assignment', 4,
      elements.depinAssignError!, elements.depinAssignBtn!,
      assets => assets.transferAsset({
        assetName: asset.name,
        recipients: [{ address, amount }]
      })
    );
  }

  /** Mint more units of a DEPIN asset that already exists. */
  async function handleDepinMint(): Promise<void> {
    const asset = depinAssets.find(a => a.name === depinSelectedAsset);
    if (!asset) return;

    const amount = Number(elements.depinMintAmount!.value);
    if (!Number.isInteger(amount) || amount <= 0) {
      elements.depinMintError!.textContent =
        'Amount must be a whole number greater than 0. DePIN assets have no decimals.';
      elements.depinMintError!.classList.remove('hidden');
      return;
    }

    await runDepinOperation(
      'Confirm DePIN Mint', 4,
      elements.depinMintError!, elements.depinMintBtn!,
      assets => assets.reissueAsset({ assetName: asset.name, quantity: amount })
    );
  }

  async function handleDepinCreate(): Promise<void> {
    const assetName = depinNameToCreate();
    if (!assetName) {
      elements.depinCreateError!.textContent = 'Enter a name for the asset.';
      elements.depinCreateError!.classList.remove('hidden');
      return;
    }
    const quantity = Number(elements.depinNewQuantity!.value) || 1;

    await runDepinOperation(
      depinParent(assetName) ? 'Confirm Sub-DePIN Creation' : 'Confirm DePIN Creation',
      depinParent(assetName) ? 5 : 4,
      elements.depinCreateError!, elements.depinCreateBtn!,
      assets => assets.createDepinAsset({ assetName, quantity })
    );
  }

  function bindDepinPanel(): void {
    if (!elements.portfolioDepinPanel) return;

    elements.depinRefreshBtn?.addEventListener('click', () => { refreshDepinAssets(); });
    elements.depinCreateRefreshBtn?.addEventListener('click', () => { refreshDepinAssets(); });

    elements.depinModeTabs?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('.asset-mode-btn') as HTMLElement | null;
      const mode = btn?.dataset.depinMode;
      if (mode !== 'CREATE' && mode !== 'MANAGE' && mode !== 'SEND') return;
      depinCardMode = mode;
      updateDepinCardMode();
      // Manage and Send need the list to pick an asset; Create does not.
      if (mode !== 'CREATE' && depinAssets.length === 0) refreshDepinAssets();
    });

    elements.depinModeToggle?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('.depin-mode-btn') as HTMLElement | null;
      if (!btn?.dataset.mode) return;
      depinMode = btn.dataset.mode as DeviceMode;
      elements.depinModeToggle!.querySelectorAll('.depin-mode-btn').forEach(b => {
        b.classList.toggle('active', (b as HTMLElement).dataset.mode === depinMode);
      });
      elements.depinApplyBtn!.textContent =
        depinMode === 'FREEZE' ? 'Block selected' : 'Unblock selected';
      renderDepinDevices();
    });

    elements.depinSelectAll?.addEventListener('click', () => {
      toDeviceRows(depinHolders, depinMode)
        .filter(r => r.selectable)
        .forEach(r => depinSelection.add(r.address));
      renderDepinDevices();
    });
    elements.depinClearSelection?.addEventListener('click', () => {
      depinSelection.clear();
      renderDepinDevices();
    });

    elements.depinApplyBtn?.addEventListener('click', () => { handleDepinDeviceAction(); });
    elements.depinCreateBtn?.addEventListener('click', () => { handleDepinCreate(); });
    elements.depinAssignBtn?.addEventListener('click', () => { handleDepinAssign(); });
    elements.depinMintBtn?.addEventListener('click', () => { handleDepinMint(); });

    elements.depinParentSelect?.addEventListener('change', updateDepinCreateHints);
    elements.depinNewName?.addEventListener('input', updateDepinCreateHints);
  }

  function bindCreateAsset() {
    if (!elements.createAssetCard) return;

    // The selected asset's decimals are looked up when building a reissue,
    // and that lookup depends on nothing else in the operation. After picking
    // it in the dropdown the user still has to type the amount, so by the
    // time they press the button it is already in resolveAssetUnits' cache
    // and the build phase makes one call fewer.
    elements.caParentSelect?.addEventListener('change', () => {
      const wallet = state.wallet as Record<string, unknown> | null;
      const selected = elements.caParentSelect!.value;
      if (!wallet || !wallet.address || !selected) return;
      const assetName = selected.endsWith('!') ? selected.slice(0, -1) : selected;
      const network = markerNetworkKey(wallet.network as string | undefined);
      resolveAssetUnits(buildRpcFn(network), assetName, 0).catch(() => {});
    });

    // Allowed chars per field: A-Z 0-9 _ .  (separator / or # not needed — handled by parent selector)
    const alphaNumDotUnderscore = /[A-Z0-9_.]/;

    bindAssetNameInput(elements.caAssetName!, alphaNumDotUnderscore);
    bindAssetNameInput(elements.caSubName!, alphaNumDotUnderscore);
    bindAssetNameInput(elements.caTag!, alphaNumDotUnderscore);
    renderVerifierPreview();

    // Type tab clicks
    elements.assetTypeTabs!.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('.asset-type-tab') as HTMLElement | null;
      if (!btn || !btn.dataset.type) return;
      state.createAssetType = btn.dataset.type;
      updateCreateAssetUI();
      // Auto-load owner tokens when switching to types that need them
      if (btn.dataset.type === 'SUB' || btn.dataset.type === 'UNIQUE' || btn.dataset.type === 'REISSUE') {
        loadOwnerTokensIntoSelect();
      }
    });

    elements.caLoadParentsBtn!.addEventListener('click', loadOwnerTokensIntoSelect);
    elements.caLoadRestrictedBasesBtn!.addEventListener('click', loadRestrictedBaseAssets);
    elements.caLoadVerifiersBtn!.addEventListener('click', loadAvailableVerifierTags);
    elements.caVerifierAddBtn!.addEventListener('click', () => appendSelectedVerifier(false));
    elements.caVerifierNegateBtn!.addEventListener('click', () => appendSelectedVerifier(true));
    elements.caVerifierAndBtn!.addEventListener('click', () => appendVerifierOperator('&'));
    elements.caVerifierOrBtn!.addEventListener('click', () => appendVerifierOperator('|'));
    elements.caVerifierClearBtn!.addEventListener('click', () => {
      elements.caVerifier!.value = '';
      renderVerifierPreview();
    });
    elements.caCreateBtn!.addEventListener('click', handleCreateAsset);

    // Mode toggle
    elements.assetModeToggle!.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('.asset-mode-btn') as HTMLElement | null;
      if (!btn || !btn.dataset.mode) return;
      updateCardMode(btn.dataset.mode as 'CREATE' | 'CONFIGURE');
    });

    // Configure panel tab clicks
    elements.cfTypeTabs!.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('.asset-type-tab') as HTMLElement | null;
      if (!btn || !btn.dataset.type) return;
      state.configAssetType = btn.dataset.type;
      updateConfigureAssetUI();
      loadOwnerTokensIntoCfSelect();
    });

    elements.cfLoadTokensBtn!.addEventListener('click', loadOwnerTokensIntoCfSelect);

    // Picking the asset is what triggers the holder lookup: that is when the
    // user knows what they want to operate on.
    elements.cfOwnerTokenSelect!.addEventListener('change', () => {
      loadHoldersForSelectedAsset();
    });
    elements.cfHoldersRefreshBtn!.addEventListener('click', () => {
      loadHoldersForSelectedAsset();
    });
    elements.cfHoldersSelectAll!.addEventListener('click', () => {
      selectableAddresses(cfHolders?.holders || [], cfFreezeMode())
        .forEach(address => cfHolderSelection.add(address));
      renderHolders();
    });
    elements.cfHoldersClear!.addEventListener('click', () => {
      cfHolderSelection.clear();
      renderHolders();
    });
    elements.cfApplyBtn!.addEventListener('click', handleConfigureAsset);

    // Global toggle in configure panel
    elements.cfGlobal!.addEventListener('change', updateConfigureAssetUI);

    // Change verifier toggle in configure panel
    elements.cfChangeVerifier!.addEventListener('change', updateConfigureAssetUI);

    // Confirm modal
    elements.caTxBroadcastBtn!.addEventListener('click', handleBroadcast);
    elements.caTxCancelBtn!.addEventListener('click', () => {
      state.pendingSignedTx = null;
      confirmPreparing.close();
      // The send panel opens this modal too now, so its button is restored;
      // and the create label is set by updateCreateAssetUI, which knows
      // whether it is "Create Asset" or "Reissue Asset".
      if (elements.sendSubmitBtn) {
        elements.sendSubmitBtn.disabled = false;
        elements.sendSubmitBtn.textContent = 'Send';
      }
      if (state.cardMode === 'CREATE') {
        elements.caCreateBtn!.disabled = false;
        updateCreateAssetUI();
      } else {
        elements.cfApplyBtn!.disabled = false;
        updateConfigureAssetUI(); // restores button text
      }
    });
    elements.caTxRawToggle!.addEventListener('click', () => {
      const hidden = elements.caTxRawHex!.classList.toggle('hidden');
      elements.caTxRawToggle!.textContent = hidden ? ' Show raw hex' : ' Hide raw hex';
    });
    elements.caTxDebugToggle!.addEventListener('click', () => {
      const hidden = elements.caTxDebugJson!.classList.toggle('hidden');
      elements.caTxDebugToggle!.textContent = hidden
        ? ' Show debug (outputs JSON + unsigned raw)'
        : ' Hide debug';
    });

    elements.caNewBtn!.addEventListener('click', () => {
      elements.caResult!.classList.add('hidden');
      elements.caError!.classList.add('hidden');
      elements.cfError!.classList.add('hidden');
      if (state.cardMode === 'CREATE') {
        elements.caCreateBtn!.classList.remove('hidden');
        elements.caCreateBtn!.disabled = false;
        elements.caCreateBtn!.textContent = 'Create Asset';
        elements.caAssetName!.value = '';
        elements.caSubName!.value = '';
        elements.caTag!.value = '';
        elements.caParentSelect!.value = '';
        elements.caRestrictedBaseSelect!.value = '';
        elements.caQuantity!.value = '';
        elements.caIpfsHash!.value = '';
        elements.caVerifier!.value = '';
        renderVerifierPreview();
      } else {
        elements.cfApplyBtn!.classList.remove('hidden');
        elements.cfApplyBtn!.disabled = false;
        elements.cfAddresses!.value = '';
        elements.cfQuantity!.value = '';
        elements.cfNewVerifier!.value = '';
        elements.cfNewIpfs!.value = '';
        elements.cfGlobal!.checked = false;
        elements.cfChangeVerifier!.checked = false;
        updateConfigureAssetUI();
      }
    });

    updateCreateAssetUI();
    updateConfigureAssetUI();
  }

  // ── Boot ───────────────────────────────────────────────────────────────────

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.addEventListener('beforeunload', () => {
    stopAutoRefresh();
    stopLockWatch();
    stopHwStatusMonitor();
  });
})();
