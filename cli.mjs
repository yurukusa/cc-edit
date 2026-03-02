#!/usr/bin/env node

// cc-edit — What files does Claude Code edit most? Edit tool analysis.
// Zero dependencies. Reads ~/.claude/projects/ session transcripts.

import { readdir, stat } from 'node:fs/promises';
import { join, basename, extname } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';

const CONCURRENCY = 8;

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m',
  blue: '\x1b[34m', purple: '\x1b[35m',
};

function bar(pct, width = 20, color = C.cyan) {
  const filled = Math.round(pct * width);
  return color + '█'.repeat(filled) + C.dim + '░'.repeat(width - filled) + C.reset;
}

function extractProject(filePath) {
  const parts = filePath.split('/');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === 'projects' && i + 1 < parts.length) return parts[i + 1];
    if (parts[i] === 'aetheria' || parts[i] === 'draemorth') return parts[i];
  }
  return null;
}

async function analyzeFile(filePath) {
  let edits = 0;
  let replaceAllCount = 0;
  let totalOldLen = 0;
  let totalNewLen = 0;
  const fileCounts = new Map();
  const extCounts = new Map();
  const projectCounts = new Map();
  let maxEditsInFile = 0;

  const rl = createInterface({
    input: createReadStream(filePath),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line || !line.includes('"Edit"')) continue;

    let data;
    try { data = JSON.parse(line); } catch { continue; }

    const content = data?.message?.content;
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (block?.type !== 'tool_use' || block?.name !== 'Edit') continue;
      const inp = block?.input;
      if (!inp) continue;

      edits++;
      if (inp.replace_all) replaceAllCount++;

      const fp = inp.file_path || '';
      if (fp) {
        const name = basename(fp);
        fileCounts.set(name, (fileCounts.get(name) || 0) + 1);
        const ext = extname(fp) || '(no ext)';
        extCounts.set(ext, (extCounts.get(ext) || 0) + 1);
        const proj = extractProject(fp);
        if (proj) projectCounts.set(proj, (projectCounts.get(proj) || 0) + 1);
      }

      const oldLen = (inp.old_string || '').length;
      const newLen = (inp.new_string || '').length;
      totalOldLen += oldLen;
      totalNewLen += newLen;
    }
  }

  for (const v of fileCounts.values()) {
    if (v > maxEditsInFile) maxEditsInFile = v;
  }

  return { edits, replaceAllCount, totalOldLen, totalNewLen, fileCounts, extCounts, projectCounts, maxEditsInFile };
}

async function scan() {
  const projectsDir = join(homedir(), '.claude', 'projects');
  let projectDirs;
  try { projectDirs = await readdir(projectsDir); } catch { return null; }

  const tasks = [];
  for (const pd of projectDirs) {
    const pp = join(projectsDir, pd);
    const ps = await stat(pp).catch(() => null);
    if (!ps?.isDirectory()) continue;
    const files = await readdir(pp).catch(() => []);
    for (const f of files) {
      if (f.endsWith('.jsonl')) tasks.push(join(pp, f));
    }
    for (const f of files) {
      const sp = join(pp, f, 'subagents');
      const ss = await stat(sp).catch(() => null);
      if (!ss?.isDirectory()) continue;
      const sfs = await readdir(sp).catch(() => []);
      for (const sf of sfs) {
        if (sf.endsWith('.jsonl')) tasks.push(join(sp, sf));
      }
    }
  }

  let globalEdits = 0;
  let globalReplaceAll = 0;
  let globalOldLen = 0;
  let globalNewLen = 0;
  const globalFiles = new Map();
  const globalExts = new Map();
  const globalProjects = new Map();
  let globalMaxFile = 0;

  for (let i = 0; i < tasks.length; i += CONCURRENCY) {
    const batch = tasks.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async p => {
      const st = await stat(p).catch(() => null);
      if (!st || st.size < 100) return null;
      return analyzeFile(p).catch(() => null);
    }));

    for (const r of results) {
      if (!r || r.edits === 0) continue;
      globalEdits += r.edits;
      globalReplaceAll += r.replaceAllCount;
      globalOldLen += r.totalOldLen;
      globalNewLen += r.totalNewLen;
      for (const [k, v] of r.fileCounts) {
        globalFiles.set(k, (globalFiles.get(k) || 0) + v);
      }
      for (const [k, v] of r.extCounts) {
        globalExts.set(k, (globalExts.get(k) || 0) + v);
      }
      for (const [k, v] of r.projectCounts) {
        globalProjects.set(k, (globalProjects.get(k) || 0) + v);
      }
      if (r.maxEditsInFile > globalMaxFile) globalMaxFile = r.maxEditsInFile;
    }
  }

  const sortedFiles = [...globalFiles.entries()].sort((a, b) => b[1] - a[1]);
  const sortedExts = [...globalExts.entries()].sort((a, b) => b[1] - a[1]);
  const sortedProjects = [...globalProjects.entries()].sort((a, b) => b[1] - a[1]);
  const hallOfFame = sortedFiles.filter(([, v]) => v >= 500);
  const avgOldLen = globalEdits > 0 ? globalOldLen / globalEdits : 0;
  const avgNewLen = globalEdits > 0 ? globalNewLen / globalEdits : 0;
  const growthRatio = globalOldLen > 0 ? globalNewLen / globalOldLen : 1;

  return {
    totalEdits: globalEdits,
    replaceAllCount: globalReplaceAll,
    replaceAllRate: globalEdits > 0 ? globalReplaceAll / globalEdits * 100 : 0,
    avgOldLen,
    avgNewLen,
    growthRatio,
    topFiles: sortedFiles.slice(0, 15),
    hallOfFame,
    topExts: sortedExts.slice(0, 10),
    topProjects: sortedProjects.slice(0, 8),
    uniqueFiles: globalFiles.size,
  };
}

const jsonMode = process.argv.includes('--json');

if (!jsonMode) process.stdout.write(`  ${C.dim}Scanning Edit calls...${C.reset}\r`);

const data = await scan();
if (!data) {
  console.error('Could not read ~/.claude/projects/');
  process.exit(1);
}

const {
  totalEdits, replaceAllCount, replaceAllRate,
  avgOldLen, avgNewLen, growthRatio,
  topFiles, hallOfFame, topExts, topProjects, uniqueFiles,
} = data;

if (jsonMode) {
  console.log(JSON.stringify({
    version: '1.0.0',
    totalEdits,
    uniqueFiles,
    replaceAllCount,
    replaceAllRate: +replaceAllRate.toFixed(1),
    avgOldStringLen: +avgOldLen.toFixed(0),
    avgNewStringLen: +avgNewLen.toFixed(0),
    growthRatio: +growthRatio.toFixed(2),
    hallOfFame: hallOfFame.map(([f, c]) => ({ file: f, edits: c })),
    topFiles: topFiles.map(([f, c]) => ({ file: f, edits: c })),
    topExtensions: topExts.map(([e, c]) => ({ ext: e, edits: c })),
    topProjects: topProjects.map(([p, c]) => ({ project: p, edits: c })),
  }, null, 2));
  process.exit(0);
}

// ── Display ──────────────────────────────────────────────────────

console.log(`\n  ${C.bold}${C.cyan}cc-edit — Edit Tool Analysis${C.reset}`);
console.log(`  ${'═'.repeat(40)}`);

// Overview
console.log(`\n  ${C.bold}▸ Overview${C.reset}`);
console.log(`    Total Edit calls:   ${C.bold}${totalEdits.toLocaleString()}${C.reset}`);
console.log(`    Unique files:       ${C.dim}${uniqueFiles.toLocaleString()}${C.reset}`);
console.log(`    replace_all used:   ${C.dim}${replaceAllCount.toLocaleString()} (${replaceAllRate.toFixed(1)}%)${C.reset}`);
console.log(`    Avg old_string:     ${C.dim}${avgOldLen.toFixed(0)} chars${C.reset}`);
console.log(`    Avg new_string:     ${C.dim}${avgNewLen.toFixed(0)} chars${C.reset}`);
const growthColor = growthRatio > 1 ? C.green : growthRatio < 1 ? C.yellow : C.dim;
const growthLabel = growthRatio > 1 ? 'expansions > deletions' : growthRatio < 1 ? 'deletions > expansions' : 'balanced';
console.log(`    Growth ratio:       ${growthColor}${growthRatio.toFixed(2)}x ${C.dim}(${growthLabel})${C.reset}`);

// Hall of Fame
if (hallOfFame.length > 0) {
  console.log(`\n  ${C.bold}▸ Hall of Fame (500+ edits)${C.reset}`);
  for (const [f, c] of hallOfFame) {
    console.log(`    ${C.yellow}${C.bold}${f.padEnd(28)}${C.reset}  ${C.yellow}${c.toLocaleString()} edits${C.reset}`);
  }
}

// Top files
console.log(`\n  ${C.bold}▸ Most edited files${C.reset}`);
const maxFileEdits = topFiles[0]?.[1] || 1;
for (const [f, c] of topFiles.slice(0, 10)) {
  const color = c >= 500 ? C.yellow : c >= 100 ? C.cyan : C.dim;
  const b = bar(c / maxFileEdits, 16, color);
  console.log(`    ${color}${f.padEnd(28)}${C.reset}  ${b}  ${C.dim}${c.toLocaleString()}${C.reset}`);
}

// Extensions
console.log(`\n  ${C.bold}▸ By file type${C.reset}`);
const maxExt = topExts[0]?.[1] || 1;
for (const [e, c] of topExts.slice(0, 8)) {
  const pct = c / totalEdits * 100;
  const b = bar(c / maxExt, 16, C.blue);
  console.log(`    ${C.blue}${e.padEnd(12)}${C.reset}  ${b}  ${C.dim}${pct.toFixed(1)}%  (${c.toLocaleString()})${C.reset}`);
}

// Top projects
if (topProjects.length > 0) {
  console.log(`\n  ${C.bold}▸ By project${C.reset}`);
  const maxProj = topProjects[0]?.[1] || 1;
  for (const [p, c] of topProjects.slice(0, 6)) {
    const b = bar(c / maxProj, 14, C.purple);
    console.log(`    ${C.purple}${p.padEnd(20)}${C.reset}  ${b}  ${C.dim}${c.toLocaleString()}${C.reset}`);
  }
}

// Insights
console.log(`\n  ${C.bold}▸ Insights${C.reset}`);
console.log(`    ${C.dim}${totalEdits.toLocaleString()} edits across ${uniqueFiles.toLocaleString()} unique files.${C.reset}`);
if (hallOfFame.length > 0) {
  const names = hallOfFame.map(([f]) => f).join(', ');
  console.log(`    ${C.yellow}Hall of Fame: ${names} — these files define your project.${C.reset}`);
}
console.log(`    ${C.dim}Code grew ${growthRatio.toFixed(2)}x on average — new_string is ${((growthRatio - 1) * 100).toFixed(0)}% ${growthRatio >= 1 ? 'larger' : 'smaller'} than old_string.${C.reset}`);
console.log(`    ${C.dim}replace_all: ${replaceAllRate.toFixed(1)}% of edits — surgical precision preferred.${C.reset}`);

console.log();
console.log(`  ${C.dim}─── Share ───${C.reset}`);
console.log(`  ${C.dim}${totalEdits.toLocaleString()} edits across ${uniqueFiles.toLocaleString()} files. ${growthRatio.toFixed(2)}x growth ratio. #ClaudeCode${C.reset}`);
console.log();
