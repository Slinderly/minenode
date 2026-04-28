#!/usr/bin/env node
// Postinstall patches for the Bedrock stack so it works inside Replit's
// Nix container without C++ build tools, AND actually completes the
// RakNet handshake against modern servers.
//
// Two patches:
//   1) bedrock-protocol → switch the default RakNet backend from
//      `raknet-native` (needs cmake + g++) to the pure-JS `jsp-raknet`.
//   2) jsp-raknet → bump RAKNET_PROTOCOL from 10 to 11. Modern Bedrock
//      servers (PocketMine-MP, vanilla bedrock-server, Magmanode, Aternos)
//      require protocol version 11 and reply with INCOMPATIBLE_PROTOCOL
//      (0x19) when they see version 10, which the upstream library
//      misinterprets as a generic "rejected" and silently retries forever.
import fs from 'fs';
import path from 'path';

function patchFile(target, label, replacers) {
  if (!fs.existsSync(target)) {
    console.log(`[patch-bedrock] ${label}: not found, skipping`);
    return;
  }
  const original = fs.readFileSync(target, 'utf8');
  let patched = original;
  for (const { from, to } of replacers) {
    patched = patched.replace(from, to);
  }
  if (original === patched) {
    console.log(`[patch-bedrock] ${label}: already patched`);
  } else {
    fs.writeFileSync(target, patched);
    console.log(`[patch-bedrock] ${label}: patched`);
  }
}

patchFile(
  path.resolve('node_modules/bedrock-protocol/src/createClient.js'),
  'bedrock-protocol/createClient',
  [
    {
      from: /require\('\.\/rak'\)\(['"](?:raknet-native|raknet-node)['"]\)/g,
      to: "require('./rak')('jsp-raknet')",
    },
  ],
);

patchFile(
  path.resolve('node_modules/jsp-raknet/js/Client.js'),
  'jsp-raknet/Client',
  [
    {
      from: /const RAKNET_PROTOCOL = 10;/g,
      to: 'const RAKNET_PROTOCOL = 11;',
    },
  ],
);
