import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import DOMPurify from 'dompurify';

// In Node without a browser window, dompurify exports without addHook/sanitize.
// Provide minimal no-op hooks so Mermaid flowchart/text parser runs cleanly in Node.
if (typeof DOMPurify.addHook !== 'function') {
  DOMPurify.addHook = () => {};
}
if (typeof DOMPurify.removeHook !== 'function') {
  DOMPurify.removeHook = () => {};
}
if (typeof DOMPurify.sanitize !== 'function') {
  DOMPurify.sanitize = (x) => x;
}

const { default: mermaid } = await import('mermaid');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'public', 'data', 'system-design', 'index.json');
const MODULES_DIR = path.join(ROOT, 'public', 'data', 'system-design', 'modules');

const REQUIRED_HEADINGS = [
  'What and why',
  'How it works',
  'Spring Boot connection',
  'Real-world example',
  'Trade-offs',
  'Confusion trap',
  'Interview tip',
  'Quick check'
];

mermaid.initialize({ startOnLoad: false });

async function main() {
  if (!fs.existsSync(INDEX_PATH)) {
    console.error(`FAIL: Missing index.json at ${INDEX_PATH}`);
    process.exit(1);
  }

  const indexData = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'));
  const stages = Array.isArray(indexData?.stages) ? indexData.stages : [];
  const allModules = stages.flatMap((s) =>
    (s.modules || []).map((m) => ({ ...m, stage: s.stage, stageTitle: s.title }))
  );

  let totalMermaidBlocks = 0;
  const failures = [];

  for (const mod of allModules) {
    const filePath = path.join(MODULES_DIR, `${mod.slug}.md`);

    if (!fs.existsSync(filePath)) {
      failures.push(`[${mod.slug}] Missing module file: ${filePath}`);
      continue;
    }

    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);

    // Extract level-2 headings (## Heading) outside code blocks
    const h2Headings = [];
    let inFence = false;
    for (const line of lines) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (!inFence) {
        const match = /^##\s+(.+?)\s*$/.exec(line);
        if (match) {
          h2Headings.push(match[1]);
        }
      }
    }

    // Check required headings presence & order
    let lastPos = -1;
    for (const req of REQUIRED_HEADINGS) {
      const idx = h2Headings.findIndex((h) => h.toLowerCase() === req.toLowerCase());
      if (idx === -1) {
        failures.push(`[${mod.slug}] Missing required heading: "## ${req}"`);
      } else if (idx < lastPos) {
        failures.push(`[${mod.slug}] Heading "## ${req}" is out of expected order`);
      } else {
        lastPos = idx;
      }
    }

    // Extract all ```mermaid ... ``` blocks
    const mermaidRegex = /```mermaid\s*\r?\n([\s\S]*?)```/g;
    let match;
    let blockIdx = 0;
    while ((match = mermaidRegex.exec(content)) !== null) {
      blockIdx++;
      totalMermaidBlocks++;
      const diagramCode = match[1].trim();
      try {
        await mermaid.parse(diagramCode);
      } catch (err) {
        failures.push(
          `[${mod.slug}] Mermaid block #${blockIdx} parse error: ${err?.message || String(err)}`
        );
      }
    }
  }

  console.log(`Checked ${allModules.length} modules across ${stages.length} stages.`);
  console.log(`Validated ${totalMermaidBlocks} Mermaid blocks.`);

  if (failures.length > 0) {
    console.error(`\nFOUND ${failures.length} FAILURE(S):`);
    for (const f of failures) {
      console.error(` - ${f}`);
    }
    process.exit(1);
  }

  console.log('PASS: All modules exist, all required headings are present in order, and all Mermaid diagrams parse cleanly.');
}

main().catch((err) => {
  console.error('Check script crashed:', err);
  process.exit(1);
});
