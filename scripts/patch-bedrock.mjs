#!/usr/bin/env node
// Patch bedrock-protocol so it does not eagerly require the native raknet
// binding. We use the pure-JS `jsp-raknet` backend so no C++ toolchain is
// needed inside the Replit container.
import fs from 'fs';
import path from 'path';

const target = path.resolve('node_modules/bedrock-protocol/src/createClient.js');
if (!fs.existsSync(target)) {
  console.log('[patch-bedrock] createClient.js not found, skipping');
  process.exit(0);
}

const original = fs.readFileSync(target, 'utf8');
const patched = original.replace(
  /require\('\.\/rak'\)\('raknet-native'\)/g,
  "require('./rak')('jsp-raknet')",
);

if (original === patched) {
  console.log('[patch-bedrock] already patched, nothing to do');
} else {
  fs.writeFileSync(target, patched);
  console.log('[patch-bedrock] switched bedrock-protocol to jsp-raknet backend');
}
