// Standalone tool: pulls a chain's latest PriceFull file straight from the
// Cerberus portal and writes it to disk — no Mongo involved. Useful for
// eyeballing the raw source data for a chain locally.
//
// Usage: npx ts-node scripts/download-catalog.ts <chainId> [outDir]
// Example: npx ts-node scripts/download-catalog.ts osher_ad ./out

import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { cerberusLogin, cerberusListFiles, pickLatestFile, downloadFile } from '../lib/cerberus';
import { parsePriceItemsXml } from '../lib/parse';
import { CHAINS, findChain } from '../lib/chains';

async function main() {
  const chainId = process.argv[2];
  const outDir = process.argv[3] ?? '.';

  if (!chainId) {
    console.error(`Usage: npx ts-node scripts/download-catalog.ts <chainId> [outDir]`);
    console.error(`Known chains: ${CHAINS.map((c) => c.id).join(', ')}`);
    process.exit(1);
  }

  const chain = findChain(chainId);
  if (!chain) {
    console.error(`Unknown chain "${chainId}". Known chains: ${CHAINS.map((c) => c.id).join(', ')}`);
    process.exit(1);
  }

  mkdirSync(outDir, { recursive: true });

  console.log(`Logging into Cerberus as "${chain.username}"...`);
  const cookie = await cerberusLogin(chain.username);

  console.log('Listing PriceFull files...');
  const files = await cerberusListFiles(cookie, 'PriceFull');
  const file = pickLatestFile(files, chain.storeId);
  if (!file) {
    console.error('No PriceFull file found for this chain.');
    process.exit(1);
  }

  console.log(`Downloading ${file}...`);
  const xml = await downloadFile(cookie, file);

  const xmlPath = join(outDir, `${chain.id}.PriceFull.xml`);
  writeFileSync(xmlPath, xml, 'utf8');
  console.log(`Wrote raw XML to ${xmlPath} (${xml.length.toLocaleString()} chars)`);

  const items = parsePriceItemsXml(xml, Number.MAX_SAFE_INTEGER);
  const jsonPath = join(outDir, `${chain.id}.catalog.json`);
  writeFileSync(jsonPath, JSON.stringify(items, null, 2), 'utf8');
  console.log(`Wrote parsed catalog to ${jsonPath} (${items.length.toLocaleString()} items)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
