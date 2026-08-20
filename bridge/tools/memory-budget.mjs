#!/usr/bin/env node
/**
 * bridge/tools/memory-budget.mjs
 * 메모리 예산 검사기 (Memory Budget Auditor)
 *
 * -- 가정 (Assumptions) ---------------------------------------------------
 *  1. 토큰 추정: bytes / 3 (한국어 혼합 텍스트 근사치; 실제 토큰 수와 +-30% 오차 가능)
 *     영문 전용이라면 bytes / 4가 더 정확하나, 이 레포는 한국어 비중이 높으므로 /3 사용.
 *  2. 파일 인코딩: UTF-8
 *  3. 색인 파일명: MEMORY.md (대소문자 구분)
 *  4. 색인 줄 형식: `- [제목](파일.md) -- ...` (마크다운 링크)
 *  5. 내부 링크 형식: [[슬러그]] (슬러그 = 확장자 없는 파일명)
 *  6. frontmatter: YAML 블록 (--- 로 감싸짐), 선택적
 *  7. 의존성: Node.js 내장 모듈만 사용 (fs, path, process, os)
 *  8. 읽기 전용: 이 도구는 어떤 파일도 수정하지 않는다.
 * -------------------------------------------------------------------------
 *
 * CLI:
 *   node bridge/tools/memory-budget.mjs [--dir <path>] [--budget <tokens>] [--json]
 *
 * Export:
 *   auditMemory({ dir, budgetTokens })
 *   -> { files, over_budget, index_mismatch, broken_links, totals }
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import process from 'process';

const DEFAULT_DIR = path.join(
  os.homedir(),
  '.claude', 'projects', 'C--Users------claude', 'memory'
);
const DEFAULT_BUDGET = 2000;
const INDEX_FILENAME = 'MEMORY.md';
const BYTES_PER_TOKEN = 3; // 한국어 혼합 근사

function estimateTokens(bytes) {
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}

function parseH2Sections(content) {
  let body = content;
  if (content.startsWith('---')) {
    const end = content.indexOf('\n---', 3);
    if (end !== -1) body = content.slice(end + 4);
  }

  const lines = body.split('\n');
  const sections = [];
  let currentHeading = '(frontmatter/intro)';
  let currentLines = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const text = currentLines.join('\n');
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > 0) {
        sections.push({ heading: currentHeading, bytes, estimatedTokens: estimateTokens(bytes) });
      }
      currentHeading = line.slice(3).trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }

  if (currentLines.length > 0) {
    const text = currentLines.join('\n');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > 0) {
      sections.push({ heading: currentHeading, bytes, estimatedTokens: estimateTokens(bytes) });
    }
  }

  return sections;
}

function computeSplitCandidates(sections, budgetTokens) {
  if (sections.length === 0) return [];
  const groups = [];
  let groupHeadings = [];
  let groupTokens = 0;
  let part = 1;

  for (const sec of sections) {
    if (groupTokens + sec.estimatedTokens > budgetTokens && groupHeadings.length > 0) {
      groups.push({ part, headings: groupHeadings, estimatedTokens: groupTokens });
      part++;
      groupHeadings = [];
      groupTokens = 0;
    }
    groupHeadings.push(sec.heading);
    groupTokens += sec.estimatedTokens;
  }
  if (groupHeadings.length > 0) {
    groups.push({ part, headings: groupHeadings, estimatedTokens: groupTokens });
  }
  return groups;
}

function extractWikiLinks(content) {
  const slugs = new Set();
  const re = /\[\[([^\]]+)\]\]/g;
  let m;
  while ((m = re.exec(content)) !== null) slugs.add(m[1].trim());
  return [...slugs];
}

function parseIndexFileNames(indexContent) {
  const fileNames = [];
  const re = /\[([^\]]+)\]\(([^)]+\.md)\)/g;
  let m;
  while ((m = re.exec(indexContent)) !== null) fileNames.push(m[2].trim());
  return fileNames;
}

export function auditMemory({ dir = DEFAULT_DIR, budgetTokens = DEFAULT_BUDGET } = {}) {
  const TOKEN_NOTE =
    '토큰 추정치는 바이트 / 3 근사값(한국어 혼합 기준). 실제 토큰과 +-30% 오차 가능.';

  let allEntries;
  try {
    allEntries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`메모리 디렉터리를 읽을 수 없습니다: ${dir}\n${err.message}`);
  }

  const mdFiles = allEntries
    .filter((e) => e.isFile() && e.name.endsWith('.md') && e.name !== INDEX_FILENAME)
    .map((e) => e.name)
    .sort();

  const indexPath = path.join(dir, INDEX_FILENAME);
  let indexContent = '';
  if (fs.existsSync(indexPath)) indexContent = fs.readFileSync(indexPath, 'utf8');
  const indexedFileNames = parseIndexFileNames(indexContent);

  const files = [];
  const overBudget = [];
  const brokenLinks = [];
  const slugSet = new Set(mdFiles.map((f) => path.basename(f, '.md')));

  for (const fname of mdFiles) {
    const fpath = path.join(dir, fname);
    const content = fs.readFileSync(fpath, 'utf8');
    const bytes = Buffer.byteLength(content, 'utf8');
    const estimatedTokens = estimateTokens(bytes);
    const sections = parseH2Sections(content);
    files.push({ name: fname, bytes, estimatedTokens, sections });

    if (estimatedTokens > budgetTokens) {
      const split_candidates = computeSplitCandidates(sections, budgetTokens);
      overBudget.push({ name: fname, bytes, estimatedTokens, budgetTokens, sections, split_candidates });
    }

    for (const slug of extractWikiLinks(content)) {
      if (!slugSet.has(slug)) brokenLinks.push({ from: fname, slug });
    }
  }

  const indexedSet = new Set(indexedFileNames);
  const dirSet = new Set(mdFiles);
  const only_in_index = indexedFileNames.filter((f) => !dirSet.has(f));
  const only_in_dir = mdFiles.filter((f) => !indexedSet.has(f));

  const totalBytes = files.reduce((s, f) => s + f.bytes, 0);
  return {
    files,
    over_budget: overBudget,
    index_mismatch: { only_in_index, only_in_dir },
    broken_links: brokenLinks,
    totals: {
      fileCount: files.length,
      totalBytes,
      estimatedTotalTokens: estimateTokens(totalBytes),
      overBudgetCount: overBudget.length,
      tokenEstimationNote: TOKEN_NOTE,
    },
  };
}

function pad(n, w = 7) { return String(n).padStart(w); }
function padEnd(s, w) { return s.padEnd(w); }

function printHumanReport(result, dir, budgetTokens) {
  const { files, over_budget, index_mismatch, broken_links, totals } = result;
  const hr = '-'.repeat(72);

  console.log(hr);
  console.log('  메모리 예산 감사 보고서  (Memory Budget Audit)');
  console.log(`  디렉터리 : ${dir}`);
  console.log(`  예산     : ${budgetTokens} 토큰/파일`);
  console.log(`  ※ ${totals.tokenEstimationNote}`);
  console.log(hr);

  console.log('\n[1] 파일별 크기 및 추정 토큰 (내림차순)');
  console.log(`  ${'파일명'.padEnd(38)} ${'크기(B)'.padStart(9)} ${'추정토큰'.padStart(9)} ${'예산초과'.padStart(8)}`);
  console.log(`  ${'-'.repeat(38)} ${'-'.repeat(9)} ${'-'.repeat(9)} ${'-'.repeat(8)}`);
  const sorted = [...files].sort((a, b) => b.estimatedTokens - a.estimatedTokens);
  for (const f of sorted) {
    const over = f.estimatedTokens > budgetTokens ? '  !! OVER' : '';
    console.log(`  ${padEnd(f.name, 38)} ${pad(f.bytes, 9)} ${pad(f.estimatedTokens, 9)}${over}`);
  }
  console.log(`  ${'합계'.padEnd(38)} ${pad(totals.totalBytes, 9)} ${pad(totals.estimatedTotalTokens, 9)}`);
  console.log(`  파일 수: ${totals.fileCount}개  |  예산 초과: ${totals.overBudgetCount}개`);

  if (over_budget.length === 0) {
    console.log('\n[2] 예산 초과 없음');
  } else {
    console.log(`\n[2] 예산 초과 파일 (${over_budget.length}개) -- 분할 제안`);
    for (const f of over_budget) {
      console.log(`\n  >> ${f.name}  (${f.estimatedTokens} 토큰 추정, 예산 ${budgetTokens})`);
      console.log(`     H2 섹션 구조:`);
      for (const sec of f.sections) {
        const marker = sec.estimatedTokens > budgetTokens ? ' <- 단독으로도 초과' : '';
        console.log(`       * ${padEnd(sec.heading, 40)} ${pad(sec.estimatedTokens, 6)} 토큰${marker}`);
      }
      console.log(`     분할 제안 (각 조각 <= ${budgetTokens} 토큰 목표):`);
      if (f.split_candidates.length <= 1) {
        console.log(`       ※ H2 섹션 단위로도 단일 파트가 예산 초과 - 더 세밀한 분할 필요`);
      }
      for (const grp of f.split_candidates) {
        console.log(`       Part ${grp.part}: [${grp.headings.join(' / ')}]  ~= ${grp.estimatedTokens} 토큰`);
      }
    }
  }

  console.log('\n[3] 색인(MEMORY.md) 일치 검사');
  if (index_mismatch.only_in_index.length === 0 && index_mismatch.only_in_dir.length === 0) {
    console.log('  색인과 파일이 일치합니다');
  } else {
    if (index_mismatch.only_in_index.length > 0)
      console.log(`  색인에만 있음 (파일 없음): ${index_mismatch.only_in_index.join(', ')}`);
    if (index_mismatch.only_in_dir.length > 0)
      console.log(`  디렉터리에만 있음 (색인 누락): ${index_mismatch.only_in_dir.join(', ')}`);
  }

  console.log('\n[4] 끊어진 위키 링크 [[슬러그]] 검사');
  console.log('  ※ 미생성 링크는 정상(CLAUDE.md 규칙). 오류가 아니라 정보로 표시.');
  if (broken_links.length === 0) {
    console.log('  끊어진 링크 없음');
  } else {
    for (const bl of broken_links) console.log(`  INFO  [[${bl.slug}]]  <--  ${bl.from}`);
  }
  console.log(`\n${hr}`);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let dir = DEFAULT_DIR;
  let budgetTokens = DEFAULT_BUDGET;
  let jsonMode = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dir' && args[i + 1]) dir = args[++i];
    else if (args[i] === '--budget' && args[i + 1]) {
      const v = parseInt(args[++i], 10);
      if (!isNaN(v) && v > 0) budgetTokens = v;
    } else if (args[i] === '--json') jsonMode = true;
  }
  return { dir, budgetTokens, jsonMode };
}

const isMain =
  process.argv[1] &&
  (process.argv[1].replace(/\\/g, '/').endsWith('memory-budget.mjs'));

if (isMain) {
  const { dir, budgetTokens, jsonMode } = parseArgs(process.argv);
  let result;
  try {
    result = auditMemory({ dir, budgetTokens });
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHumanReport(result, dir, budgetTokens);
  }
  process.exit(0);
}
