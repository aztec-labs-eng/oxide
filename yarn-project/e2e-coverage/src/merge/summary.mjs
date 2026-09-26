/**
 * @typedef {import('./merge.mjs').MergeReport} MergeReport
 * @typedef {import('./status.mjs').UnitReport} UnitReport
 */

/**
 * @param {string} text
 * @returns {string}
 */
function code(text) {
  return `\`${text.replace(/`/g, "'")}\``;
}

/**
 * @param {number[]} lines
 * @returns {string}
 */
function lineList(lines) {
  return lines.length > 12 ? `${lines.slice(0, 12).join(', ')}, …` : lines.join(', ');
}

/**
 * @param {string} title
 * @param {string[]} rows
 * @returns {string}
 */
function details(title, rows) {
  return rows.length === 0 ? '' : `<details><summary>${title}</summary>\n\n${rows.join('\n')}\n\n</details>\n\n`;
}

/**
 * @param {MergeReport} report
 * @returns {string}
 */
function verdict(report) {
  if (!report.collectionComplete) {
    return 'The collection is not valid. The report below is incomplete.';
  }
  if (!report.testsPassed) {
    return 'Some suites failed, so this run is report only.';
  }
  if (!report.enforced) {
    return 'Report only: the gap list does not decide the result.';
  }
  return report.gate.failures.length > 0 ? 'The gap list check failed.' : 'The gap list check passed.';
}

/**
 * The job summary in GitHub markdown.
 * @param {MergeReport} report
 * @returns {string}
 */
export function renderSummary(report) {
  const l1 = report.units.filter(u => u.layer === 'l1');
  const gated = l1.filter(u => u.gated);
  /** @param {UnitReport['status']} status */
  const withStatus = status => gated.filter(u => u.status === status);
  const uncovered = withStatus('uncovered');
  const partial = withStatus('partial');
  const unmapped = withStatus('unmapped');
  let out = `## E2E reach coverage (L1)\n\n**${verdict(report)}**\n\n`;
  out += '| Gated units | Count |\n|---|---|\n';
  out += `| Covered: every mapped anchor ran | ${withStatus('covered').length} |\n`;
  out += `| Partial: reached, some anchors did not run (inferred) | ${partial.length} |\n`;
  out += `| Uncovered: no mapped anchor ran | ${uncovered.length} |\n`;
  out += `| Unknown: collection is incomplete | ${withStatus('unknown').length} |\n`;
  out += `| Unmapped: no anchors, no evidence either way | ${unmapped.length} |\n`;
  out += `\nNot gated (external or public view and pure): ${l1.length - gated.length}.\n\n`;

  const valid = report.shards.filter(s => s.valid).length;
  out += `### Collection\n\n${valid} of ${report.shards.length} shards are valid.\n\n`;
  const invalid = report.shards.filter(s => !s.valid);
  const runProblems = report.collectionFailures.filter(f => !report.shards.some(s => f.startsWith(`${s.suite}: `)));
  for (const problem of runProblems) {
    out += `- ${problem}\n`;
  }
  if (invalid.length > 0) {
    out += `${runProblems.length > 0 ? '\n' : ''}| Suite | Tests | Problems |\n|---|---|---|\n`;
    for (const shard of invalid) {
      const note = shard.testOutcome === 'failed' ? ' (no data: the tests failed)' : '';
      out += `| ${shard.suite} | ${shard.testOutcome} | ${shard.problems.join('; ')}${note} |\n`;
    }
    out += '\n';
  }

  if (report.diff) {
    out += `### Changed units that the e2e suites do not fully reach\n\nCompared with ${code(report.diff.mergeBase.slice(0, 12))}.`;
    out += ' These rows do not fail the job.\n\n';
    if (report.diff.changedUnits.length === 0) {
      out += 'None.\n\n';
    } else {
      out += '| Unit | Status | Unreached lines | Unmapped statements |\n|---|---|---|---|\n';
      for (const u of report.diff.changedUnits) {
        const quality = u.unmappedStatements > 0 ? `${u.unmappedStatements} of ${u.statements}` : '';
        out += `| ${code(u.id)} | ${u.status} | ${lineList(u.unreachedLines)} | ${quality} |\n`;
      }
      out += '\n';
    }
    if (report.diff.tsChanges.length > 0) {
      out += 'Changed TS lines that no suite runs (report only):\n\n| File | Lines |\n|---|---|\n';
      for (const t of report.diff.tsChanges) {
        const note = t.loaded ? '' : ' (no suite loads the file)';
        out += `| ${code(t.path)} | ${lineList(t.unhitLines)}${note} |\n`;
      }
      out += '\n';
    }
    if (report.diff.gapChanges.length > 0) {
      out += 'Gap-list entries that this change adds or loosens:\n\n';
      for (const g of report.diff.gapChanges) {
        const change = g.from ? `loosened from ${g.from}` : 'added';
        out += `- ${code(g.unit)} ${g.status} (${change}): ${g.reason}\n`;
      }
      out += '\n';
    }
  }

  const { failures, notices } = report.gate;
  if (failures.length > 0 || notices.length > 0) {
    const title = report.enforced ? 'Gap list' : 'Gap list (would fail if the gate were on)';
    out += `### ${title}\n\n`;
    out += details(
      `${failures.length} failures`,
      failures.map(f => `- ${f.unit ? `${code(f.unit)} ` : ''}${f.message}`),
    );
    out += details(
      `${notices.length} notices`,
      notices.map(f => `- ${code(f.unit)} ${f.message}`),
    );
  }

  const loc = /** @param {UnitReport} u */ u => `${u.file}:${u.startLine}`;
  out += details(
    `Uncovered units (${uncovered.length})`,
    uncovered.map(u => `- ${code(u.id)} (${loc(u)})`),
  );
  out += details(
    `Partial units (${partial.length})`,
    partial.map(u => `- ${code(u.id)}: lines ${lineList(u.unreachedLines)} did not run`),
  );
  out += details(
    `Unmapped units (${unmapped.length})`,
    unmapped.map(u => `- ${code(u.id)} (${loc(u)})`),
  );
  const l2 = report.units.filter(u => u.layer === 'l2');
  if (l2.length > 0) {
    const l2Gated = l2.filter(u => u.gated);
    const l2Uncovered = l2Gated.filter(u => u.status === 'uncovered');
    out += '## E2E reach coverage (Noir entrypoints)\n\n';
    out += `${l2Gated.length - l2Uncovered.length} of ${l2Gated.length} gated entrypoints ran. `;
    out += `Not gated (public view): ${l2.length - l2Gated.length}. A public function counts only when a transaction `;
    out += 'enqueued it and succeeded; nested public calls are not seen.\n\n';
    out += details(
      `Entrypoints that no suite runs (${l2Uncovered.length})`,
      l2Uncovered.map(u => `- ${code(u.id)} (${u.file})`),
    );
  }
  const tsLines = report.ts.reduce((sum, f) => sum + f.lines, 0);
  const tsHit = report.ts.reduce((sum, f) => sum + f.hit, 0);
  const notLoaded = report.collectionComplete ? report.ts.filter(f => f.hit === 0) : [];
  out += `## E2E reach coverage (TS, report only)\n\n`;
  out += report.collectionComplete
    ? `${report.ts.length} files, ${tsHit} of ${tsLines} lines run. ${notLoaded.length} files run no line.\n\n`
    : `${tsHit} lines confirmed reached. Other TS reach is unknown because collection is incomplete.\n\n`;
  out += details(
    `Files that run no line (${notLoaded.length})`,
    notLoaded.map(f => `- ${code(f.path)}`),
  );
  const collectorRows = report.shards.flatMap(s =>
    s.collectors.map(
      c =>
        `| ${s.suite} | ${c.blocksTraced} | ${c.txsTraced}/${c.txsSeen} | ${c.unknownCode} | ${c.droppedHits} | ` +
        `${c.clones} | ${Math.round(c.ms / 1000)} |`,
    ),
  );
  if (collectorRows.length > 0) {
    out += details('Collectors', [
      '| Suite | Blocks | Txs traced | Unknown code | Dropped hits | Clones | Flush (s) |',
      '|---|---|---|---|---|---|---|',
      ...collectorRows,
    ]);
  }
  return out;
}

/**
 * Workflow commands for GitHub annotations: collection problems, changed units, and gate failures when the gate is on.
 * @param {MergeReport} report
 * @returns {string[]}
 */
export function annotations(report) {
  /** @param {string} text */
  const escape = text => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const lines = report.collectionFailures.map(f => `::error title=E2E coverage collection::${escape(f)}`);
  for (const t of report.diff?.tsChanges ?? []) {
    const text = `lines ${lineList(t.unhitLines)} did not run in any e2e suite`;
    lines.push(`::warning file=${t.path},line=${t.unhitLines[0]},title=E2E reach (TS)::${escape(text)}`);
  }
  for (const u of report.diff?.changedUnits ?? []) {
    const unreached = u.unreachedLines.length > 0 ? `; lines ${lineList(u.unreachedLines)} did not run` : '';
    lines.push(
      `::warning file=${u.file},line=${u.startLine},title=E2E reach::${escape(`${u.id} is ${u.status}${unreached}`)}`,
    );
  }
  if (report.enforced) {
    for (const f of report.gate.failures) {
      const where = f.report && f.report.startLine > 0 ? ` file=${f.report.file},line=${f.report.startLine},` : ' ';
      lines.push(`::error${where}title=E2E gap list::${escape(`${f.unit} ${f.message}`.trim())}`);
    }
  }
  return lines;
}
