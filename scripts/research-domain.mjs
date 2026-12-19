import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const legacy = 'https://odin-labs-ai.github.io/odin-rnd/';
export const researchOrigin = 'https://research.odin-labs.ai/';
// Files that are nothing but publication links: every legacy URL in them moves. llms.txt and agents.json are the
// agent guide (odin-rnd #355); they hold links only, never a recorded identifier.
const wholeFile = ['robots.txt', 'sitemap.xml', 'llms.txt', 'agents.json'];

// Change publication URLs only. Experiment records, archived source text and Atom IDs
// are evidence or stable identifiers and must keep their original bytes.
export function useResearchDomain(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      useResearchDomain(path);
      continue;
    }
    if (!entry.name.endsWith('.html') && !wholeFile.includes(entry.name) && entry.name !== 'feed.xml') continue;
    const before = readFileSync(path, 'utf8');
    const after = wholeFile.includes(entry.name)
      ? before.replaceAll(legacy, researchOrigin)
      : before.replace(/(\s(?:href|src|content|poster|action)=["'])(https:\/\/odin-labs-ai\.github\.io\/odin-rnd\/)/gi,
        (_, attribute) => attribute + researchOrigin);
    if (after !== before) writeFileSync(path, after);
  }
}
