import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const legacy = 'https://odin-labs-ai.github.io/odin-rnd/';
export const researchOrigin = 'https://research.odin-labs.ai/';

// Change publication URLs only. Experiment records, archived source text and Atom IDs
// are evidence or stable identifiers and must keep their original bytes.
export function useResearchDomain(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      useResearchDomain(path);
      continue;
    }
    if (!entry.name.endsWith('.html') && !['robots.txt', 'sitemap.xml', 'feed.xml'].includes(entry.name)) continue;
    const before = readFileSync(path, 'utf8');
    const after = entry.name === 'sitemap.xml' || entry.name === 'robots.txt'
      ? before.replaceAll(legacy, researchOrigin)
      : before.replace(/(\s(?:href|src|content|poster|action)=["'])(https:\/\/odin-labs-ai\.github\.io\/odin-rnd\/)/gi,
        (_, attribute) => attribute + researchOrigin);
    if (after !== before) writeFileSync(path, after);
  }
}
