#!/usr/bin/env node
// Patch bedrock-protocol so it does not eagerly require the C++ `raknet-native`
// binding (which needs cmake + a working C++ toolchain). We switch to
// `raknet-node`, a Rust implementation that ships prebuilt linux/macos/windows
// binaries — works inside the Replit Nix container with zero compile.
import fs from 'fs';
import path from 'path';

const target = path.resolve('node_modules/bedrock-protocol/src/createClient.js');
if (!fs.existsSync(target)) {
  console.log('[patch-bedrock] createClient.js not found, skipping');
  process.exit(0);
}

const original = fs.readFileSync(target, 'utf8');
const patched = original.replace(
  /require\('\.\/rak'\)\(['"](?:raknet-native|raknet-node)['"]\)/g,
  "require('./rak')('jsp-raknet')",
);

if (original === patched) {
  console.log('[patch-bedrock] already patched, nothing to do');
} else {
  fs.writeFileSync(target, patched);
  console.log('[patch-bedrock] switched bedrock-protocol to jsp-raknet backend');
}
