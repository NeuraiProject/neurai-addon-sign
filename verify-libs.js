#!/usr/bin/env node

// Gate: the bundles in src/lib/ must be byte-identical to the ones in the
// installed node_modules, and the installed versions must satisfy the ranges
// declared in package.json.
//
// This exists because src/lib/ IS the product: the extension ships those
// files, not node_modules. Before sync-libs.js was made fatal, a failed copy
// warned and kept the previous file, and src/lib/ drifted to
// create-transaction 0.3.1 — a pre-NIP-040 build that could only emit the
// legacy "rvn" marker, so every locally built asset transaction was rejected
// by any chain past activation. Nothing in the build caught it.
//
// Comparing bytes rather than a version string is deliberate: a bundle carries
// no version of its own, so identity against the resolved package is the only
// check that cannot be satisfied by a stale file.

const fs = require('fs');
const path = require('path');
const { satisfies } = require('semver');
const { dependencies } = require('./package.json');
const { packages } = require('./package-lock.json');

const ROOT = __dirname;
const DEST = path.join(ROOT, 'src', 'lib');

const BUNDLES = [
  ['NeuraiKey.js', 'neurai-key', 'NeuraiKey.global.js'],
  ['NeuraiMessage.js', 'neurai-message', 'NeuraiMessage.global.js'],
  ['NeuraiSignESP32.js', 'neurai-sign-esp32', 'NeuraiSignESP32.global.js'],
  ['NeuraiAssets.js', 'neurai-assets', 'NeuraiAssets.global.js'],
  ['NeuraiSignTransaction.js', 'neurai-sign-transaction', 'NeuraiSignTransaction.global.js'],
  ['NeuraiCreateTransaction.js', 'neurai-create-transaction', 'NeuraiCreateTransaction.global.js'],
  ['NeuraiScripts.js', 'neurai-scripts', 'NeuraiScripts.global.js']
];

const problems = [];

function checkInstalledVersion(name) {
  const manifest = path.join(ROOT, 'node_modules', name, 'package.json');
  if (!fs.existsSync(manifest)) {
    problems.push(`${name}: not installed`);
    return;
  }
  const { version } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const declared = dependencies[name];
  const locked = packages[`node_modules/${name}`];
  if (!declared || !satisfies(version, declared)) {
    problems.push(`${name}: installed ${version} does not satisfy the declared ${declared}`);
  }
  if (locked?.version !== version || packages[''].dependencies[name] !== declared) {
    problems.push(`${name}: package.json, package-lock.json and node_modules are out of sync`);
  }
  return version;
}

console.log('Verifying src/lib/ against node_modules...\n');

for (const [fileName, pkgName, globalFile] of BUNDLES) {
  const shipped = path.join(DEST, fileName);
  const source = path.join(ROOT, 'node_modules', '@neuraiproject', pkgName, 'dist', globalFile);

  if (!fs.existsSync(shipped)) { problems.push(`${fileName}: missing from src/lib/`); continue; }
  if (!fs.existsSync(source)) { problems.push(`${fileName}: @neuraiproject/${pkgName} is not installed`); continue; }

  const version = checkInstalledVersion(`@neuraiproject/${pkgName}`);
  if (!version) continue;

  if (!fs.readFileSync(shipped).equals(fs.readFileSync(source))) {
    problems.push(
      `${fileName}: shipped bundle differs from @neuraiproject/${pkgName}@${version}. ` +
      'Run "npm run sync-libs" and review the diff.'
    );
    continue;
  }

  console.log(`  ${fileName} == @neuraiproject/${pkgName}@${version}`);
}

async function verifyConnectBundle() {
  const connect = require('./neurai-connect-bundle.js');
  const shipped = path.join(DEST, connect.FILE_NAME);
  for (const name of connect.PACKAGES) {
    if (!checkInstalledVersion(name)) return;
  }
  if (!fs.existsSync(shipped)) { problems.push(`${connect.FILE_NAME}: missing from src/lib/`); return; }
  const rebuilt = await connect.buildNeuraiConnectBundle();
  if (!fs.readFileSync(shipped).equals(rebuilt)) {
    problems.push(`${connect.FILE_NAME}: shipped bundle differs from a rebuild of the installed packages. Run "npm run sync-libs".`);
    return;
  }
  console.log(`  ${connect.FILE_NAME} == built from ` +
    connect.PACKAGES.map((name) => `${name}@${connect.installedVersion(name)}`).join(', '));
}

async function finish() {
  await verifyConnectBundle();

  if (problems.length > 0) {
    console.error('\nsrc/lib/ is not in sync with the declared dependencies:\n');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  console.log('\nAll shipped bundles match their installed packages.');
}

finish().catch((err) => {
  console.error('verify-libs failed:', err);
  process.exit(1);
});
