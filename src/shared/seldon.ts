import { txCodec } from './codec.ts';
import { isTestnetNetwork, walletFamily } from './networks.ts';
import type { Utxo } from '../types/index.ts';
import type { RpcCall } from './chain-identity.ts';

// Testnet SLA1. Only public, genesis-checked RPC reads belong in the signer.
export const SELDON_PROFILE = 'e468453a7ce3124840362e08179105522e863beec1622da0ad572583154837a2';

type Wallet = { network?: string; address?: string };

/**
 * Check the actual transaction, never a dApp-provided operation label.
 * The signer is responsible for one transparent input. It cannot infer
 * ownership of the note or prove a private spend from the carrier.
 */
export async function reviewSeldonDeposit(
  hex: string, utxos: Utxo[], sighash: string, wallet: Wallet, rpc: RpcCall
): Promise<string | null> {
  const codec = txCodec();
  const tx = codec.parseTransaction(hex);
  if (tx.version === 0x31444c53) {
    throw new Error('Private Seldon spends must be prepared by the private wallet.');
  }
  if (!tx.outputs.some(o => /^6a4d....534c4431/i.test(o.scriptPubKeyHex))) return null;

  if (!isTestnetNetwork(wallet.network) || walletFamily(wallet.network) === 'legacy') {
    throw new Error('Seldon deposits require a testnet ECDSA v3 or PQ v2 account.');
  }
  if (sighash !== 'ALL' || tx.inputs.length !== 1 || tx.outputs.length !== 1 ||
      !Array.isArray(utxos) || utxos.length !== 1 || !utxos[0] || utxos[0].bareScriptHint) {
    throw new Error('A Seldon deposit must sign one input and one output with SIGHASH_ALL.');
  }
  const input = tx.inputs[0];
  const claim = utxos[0];
  if (!wallet.address || claim.txid !== input.txid || claim.vout !== input.vout ||
      (claim.address && claim.address !== wallet.address)) {
    throw new Error('Unexpected Seldon funding outpoint or account.');
  }
  const ownScript = Array.from(codec.encodeDestinationScript(wallet.address),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const prefix = walletFamily(wallet.network) === 'pq' ? '5220' : '5320';
  if (!ownScript.startsWith(prefix) || claim.scriptPubKey?.toLowerCase() !== ownScript) {
    throw new Error('The active wallet must own the Seldon funding output.');
  }

  const info = await rpc('getblockchaininfo', []) as {
    chain: string; seldon?: { activation_height: number; active_for_next_block: boolean | number };
  };
  if (info?.chain !== 'test' || info.seldon?.activation_height !== 10 ||
      ![true, 1].includes(info.seldon.active_for_next_block)) {
    throw new Error('Seldon is not active for the next testnet block.');
  }
  const pool = await rpc('getseldonstate', [SELDON_PROFILE]) as {
    protocol: string; version: number; profile: string;
  };
  if (pool?.protocol !== 'Seldon' || pool.version !== 1 || pool.profile !== SELDON_PROFILE) {
    throw new Error('Unexpected Seldon testnet profile.');
  }
  const prev = await rpc('getrawtransaction', [input.txid, true]) as { hex: string; confirmations: number };
  if (!Number.isSafeInteger(prev?.confirmations) || prev.confirmations < 1 || typeof prev.hex !== 'string') {
    throw new Error('Seldon funding must be confirmed.');
  }
  const coin = codec.parseTransaction(prev.hex).outputs[input.vout];
  if (!coin || coin.scriptPubKeyHex !== ownScript || codec.xnaToSatoshis(claim.amount) !== coin.valueSats) {
    throw new Error('The Seldon funding amount or script disagrees with the chain.');
  }
  const amount = tx.outputs[0].valueSats;
  const fee = coin.valueSats - amount;
  codec.assertSeldonDeposit(hex, { previousTx: prev.hex, vout: input.vout, amount, fee });
  return [
    'Seldon testnet deposit',
    'Private amount: ' + codec.satoshisToDecimal(amount) + ' XNA',
    'Fee: ' + codec.satoshisToDecimal(fee) + ' XNA',
    'Total spent: ' + codec.satoshisToDecimal(coin.valueSats) + ' XNA',
    'The private recipient is hidden. Only approve a deposit prepared by a wallet you trust.'
  ].join('\n');
}

/** Refresh capabilities on the actual device before spending a Seldon payout.
 * The device library then validates the complete PSBT against these capabilities. */
export async function checkPayoutFirmware(
  device: Pick<NeuraiESP32Instance, 'ping'>, inputs: Array<{ rawTxHex?: string | null }>
): Promise<void> {
  if (!inputs.some(utxo => /^534c4431/i.test(utxo.rawTxHex ?? ''))) return;
  const { capabilities } = await device.ping();
  if (!Array.isArray(capabilities) || !capabilities.includes('seldon_v1_prevout')) {
    throw new Error('This firmware cannot sign an input from a Seldon withdrawal.');
  }
}
