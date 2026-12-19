import fs from 'fs';
import path from 'path';
import b4a from 'b4a';
import PeerWallet from 'trac-wallet';

export async function walletAt(filename, WalletClass, options) {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const password = b4a.alloc(0);
  if (!fs.existsSync(filename)) {
    // Keep writing the DEX's existing wallet format, including for the trac-peer wrapper.
    const writer = new PeerWallet(options);
    await writer.ready;
    await writer.generateKeyPair(null, options.derivationPath);
    writer.exportToFile(filename, password);
    fs.chmodSync(filename, 0o600);
    if (WalletClass === PeerWallet) return writer;
  }
  const wallet = new WalletClass(options);
  await wallet.ready;
  await wallet.importFromFile(filename, password);
  return wallet;
}
