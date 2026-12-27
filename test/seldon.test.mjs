import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadBundles } from './load-bundles.mjs';
import { reviewSeldonDeposit, checkPayoutFirmware, SELDON_PROFILE } from '../src/shared/seldon.ts';

loadBundles('NeuraiKey', 'NeuraiSignTransaction', 'NeuraiSignESP32');
const codec = globalThis.NeuraiCreateTransaction;
// Public test vectors from neurai-sign-transaction. The previous transaction
// is a confirmed, zero-input Seldon withdrawal on an isolated test chain.
const { previousTx, unsigned, signed } = JSON.parse(readFileSync(new URL('./fixtures/seldon.json', import.meta.url)));
const hd = NeuraiKey.getHDKey('xna-test', 'abandon '.repeat(11) + 'about');
const key = NeuraiKey.getAddressByPath('xna-test', hd, "m/84'/1'/0'/0/0");
const wallet = { network: 'xna-ecdsa-test', address: key.address };
const coin = codec.parseTransaction(previousTx).outputs[1];
const claim = { txid: codec.computeTxid(previousTx), vout: 1, amount: 0.6, scriptPubKey: coin.scriptPubKeyHex };
const info = {chain: 'test', seldon: {activation_height: 10, active_for_next_block: true}};
const pool = {protocol: 'Seldon', version: 1, profile: SELDON_PROFILE};
function transport(overrides = {}) {
  const calls = [];
  const answers = { getblockchaininfo: info, getseldonstate: pool, getrawtransaction: {hex: previousTx, confirmations: 3}, ...overrides };
  const rpc = async (method, params) => {
    calls.push([method, params]);
    assert(Object.hasOwn(answers, method));
    return answers[method];
  };
  return { calls, rpc };
}
test('reviews a real deposit with public reads and reproduces the confirmed ECDSA signature', async () => {
  const { calls, rpc } = transport();
  const summary = await reviewSeldonDeposit(unsigned, [claim], 'ALL', wallet, rpc);
  assert.match(summary, /Private amount: 0.5 XNA/);
  assert.match(summary, /Fee: 0.1 XNA/);
  assert.match(summary, /Total spent: 0.6 XNA/);
  assert.match(summary, /recipient is hidden/);
  assert.deepEqual(calls, [
    ['getblockchaininfo', []], ['getseldonstate', [SELDON_PROFILE]], ['getrawtransaction', [claim.txid, true]]
  ]);
  const input = {
    address: key.address, assetName: 'XNA', txid: claim.txid, outputIndex: 1,
    script: claim.scriptPubKey, value: 60000000n, satoshis: 60000000n
  };
  assert.equal(NeuraiSignTransaction.sign('xna-test', unsigned, [input], { [key.address]: key.WIF }, { debug: false }), signed);
});
test('refuses private spends, Legacy, mainnet, mixed signing, hints and incorrect funding', async () => {
  const { rpc, calls } = transport();
  for (const network of ['xna-test', 'xna-legacy-test', 'xna-ecdsa', 'xna-pq']) {
    await assert.rejects(reviewSeldonDeposit(unsigned, [claim], 'ALL', { ...wallet, network }, rpc));
  }
  await assert.rejects(reviewSeldonDeposit(unsigned, [claim], 'ALL', {...wallet, network: 'xna-pq-test'}, rpc));
  await assert.rejects(reviewSeldonDeposit(previousTx, [], 'ALL', wallet, rpc), /Private Seldon spends/);
  await assert.rejects(reviewSeldonDeposit(unsigned, [claim], 'SINGLE', wallet, rpc));
  await assert.rejects(reviewSeldonDeposit(unsigned, [claim, claim], 'ALL', wallet, rpc));
  for (const patch of [{vout: 0}, {bareScriptHint: {}}, {scriptPubKey: '76a914' + '00'.repeat(20) + '88ac'}]) {
    await assert.rejects(reviewSeldonDeposit(unsigned, [{ ...claim, ...patch }], 'ALL', wallet, rpc));
  }
  assert.deepEqual(calls, []);
  await assert.rejects(reviewSeldonDeposit(unsigned, [{...claim, amount: 0.7}], 'ALL', wallet, rpc));
  await assert.rejects(reviewSeldonDeposit(signed, [claim], 'ALL', wallet, rpc));
  const tx = codec.parseTransaction(unsigned);
  tx.outputs[0].valueSats -= 1n;
  await assert.rejects(reviewSeldonDeposit(codec.serializeTransaction(tx), [claim], 'ALL', wallet, rpc));
});
test('requires a current schedule, verifier and confirmed previous transaction', async () => {
  for (const answers of [
    {getblockchaininfo: {...info, chain: 'main'}},
    {getblockchaininfo: {chain: 'test', positronic: {active_for_next_block: true}}},
    {getblockchaininfo: {...info, seldon: {...info.seldon, active_for_next_block: false}}},
    {getseldonstate: {...pool, profile: 'aa'.repeat(32)}},
    {getrawtransaction: {hex: previousTx, confirmations: 0}}
  ]) {
    await assert.rejects(reviewSeldonDeposit(unsigned, [claim], 'ALL', wallet, transport(answers).rpc));
  }
});
test('ordinary transactions use no Seldon RPC and only withdrawal prevouts require firmware support', async () => {
  const ordinary = codec.parseTransaction(unsigned);
  ordinary.outputs = [coin];
  const { calls, rpc } = transport();
  assert.equal(await reviewSeldonDeposit(codec.serializeTransaction(ordinary), [claim], 'ALL', wallet, rpc), null);
  assert.deepEqual(calls, []);
  let count = 0;
  const device = {async ping() { count++; return { capabilities: [] }; }};
  await checkPayoutFirmware(device, [{rawTxHex: signed}]);
  assert.equal(count, 0);
  await assert.rejects(checkPayoutFirmware(device, [{rawTxHex: previousTx}]), /firmware/);
  assert.equal(count, 1);
  await checkPayoutFirmware({async ping() { return {capabilities: ['seldon_v1_prevout']}; }}, [{rawTxHex: previousTx}]);
});
