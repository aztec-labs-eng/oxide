/**
 * @typedef {import('./merge.mjs').MergeReport} MergeReport
 * @typedef {import('./merge.mjs').DiffReport} DiffReport
 * @typedef {import('./status.mjs').UnitReport} UnitReport
 */

/** GitHub rejects a comment of more than 65,536 characters. */
const COMMENT_LIMIT = 60_000;

/**
 * @param {string} text
 * @returns {string}
 */
function code(text) {
  return `\`${text.replace(/`/g, "'")}\``;
}

/**
 * A table cell. GitHub splits a table row at each `|` that is not escaped, also inside a code span.
 * @param {string} text
 * @returns {string}
 */
function cell(text) {
  return text.replace(/\|/g, '\\|');
}

/**
 * @param {number[]} lines
 * @returns {string}
 */
function lineList(lines) {
  return lines.length > 12 ? `${lines.slice(0, 12).join(', ')}, …` : lines.join(', ');
}

/**
 * The part as a percent of the total, with one decimal. It rounds down, so a part that is less than the total never
 * shows as 100%.
 * @param {number} part
 * @param {number} total
 * @returns {string}
 */
function percent(part, total) {
  return total === 0 ? 'n/a' : `${(Math.floor((part * 1000) / total) / 10).toFixed(1)}%`;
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
 * The verdict as a bold paragraph, or nothing when the collection is valid, every suite passed and the gap list does
 * not decide the result.
 * @param {MergeReport} report
 * @returns {string}
 */
function verdict(report) {
  if (!report.collectionComplete) {
    return '**The collection is not valid. The report below is incomplete.**\n\n';
  }
  if (!report.testsPassed) {
    return '**Some suites failed. The report below is incomplete.**\n\n';
  }
  if (!report.enforced) {
    return '';
  }
  return report.gate.failures.length > 0 ? '**The gap list check failed.**\n\n' : '**The gap list check passed.**\n\n';
}

/**
 * How many shards are valid, the problems of the run, and the problems of each shard that is not valid.
 * @param {MergeReport} report
 * @returns {string}
 */
function renderCollection(report) {
  const valid = report.shards.filter(s => s.valid).length;
  let out = `${valid} of ${report.shards.length} shards are valid.\n\n`;
  const invalid = report.shards.filter(s => !s.valid);
  const runProblems = report.collectionFailures.filter(f => !report.shards.some(s => f.startsWith(`${s.suite}: `)));
  for (const problem of runProblems) {
    out += `- ${problem}\n`;
  }
  if (invalid.length > 0) {
    out += `${runProblems.length > 0 ? '\n' : ''}| Suite | Tests | Problems |\n|---|---|---|\n`;
    for (const shard of invalid) {
      const note = shard.testOutcome === 'failed' ? ' (no data: the tests failed)' : '';
      out += `| ${cell(shard.suite)} | ${shard.testOutcome} | ${cell(shard.problems.join('; '))}${note} |\n`;
    }
    out += '\n';
  }
  return out;
}

/**
 * The changed code that the suites do not fully reach, as three tables that are empty when they have no row: the
 * changed Solidity units, the changed TS lines, and the gap-list entries that the change adds or loosens.
 * @param {DiffReport} diff
 * @returns {{ units: string, ts: string, gaps: string }}
 */
function renderChanges(diff) {
  let units = '';
  if (diff.changedUnits.length > 0) {
    units += '| Unit | Status | Unreached lines | Unmapped statements |\n|---|---|---|---|\n';
    for (const u of diff.changedUnits) {
      const quality = u.unmappedStatements > 0 ? `${u.unmappedStatements} of ${u.statements}` : '';
      units += `| ${cell(code(u.id))} | ${u.status} | ${lineList(u.unreachedLines)} | ${quality} |\n`;
    }
    units += '\n';
  }
  let ts = '';
  if (diff.tsChanges.length > 0) {
    ts += 'Changed TS lines that no suite runs:\n\n| File | Lines |\n|---|---|\n';
    for (const t of diff.tsChanges) {
      const note = t.loaded ? '' : ' (no suite loads the file)';
      ts += `| ${cell(code(t.path))} | ${lineList(t.unhitLines)}${note} |\n`;
    }
    ts += '\n';
  }
  let gaps = '';
  if (diff.gapChanges.length > 0) {
    gaps += 'Gap-list entries that this change adds or loosens:\n\n';
    for (const g of diff.gapChanges) {
      const change = g.from ? `loosened from ${g.from}` : 'added';
      gaps += `- ${code(g.unit)} ${g.status} (${change}): ${g.reason}\n`;
    }
    gaps += '\n';
  }
  return { units, ts, gaps };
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
  /** @param {UnitReport[]} units */
  const counts = units => `${units.length} | ${percent(units.length, gated.length)}`;
  let out = `## E2E reach coverage (L1)\n\n${verdict(report)}`;
  out += '| Gated units | Count | Percent |\n|---|---|---|\n';
  out += `| Covered: every mapped anchor ran | ${counts(withStatus('covered'))} |\n`;
  out += `| Partial: reached, some anchors did not run (inferred) | ${counts(partial)} |\n`;
  out += `| Uncovered: no mapped anchor ran | ${counts(uncovered)} |\n`;
  out += `| Unknown: collection is incomplete | ${counts(withStatus('unknown'))} |\n`;
  out += `| Unmapped: no anchors, no evidence either way | ${counts(unmapped)} |\n`;
  out += `\nNot gated (external or public view and pure): ${l1.length - gated.length}.\n\n`;
  out += `### Collection\n\n${renderCollection(report)}`;

  if (report.diff) {
    out += `### Changed units that the e2e suites do not fully reach\n\nCompared with ${code(report.diff.mergeBase.slice(0, 12))}.\n\n`;
    const { units, ts, gaps } = renderChanges(report.diff);
    out += (units || 'None.\n\n') + ts + gaps;
  }

  const { failures, notices } = report.gate;
  if (report.enforced && (failures.length > 0 || notices.length > 0)) {
    out += '### Gap list\n\n';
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
    const l2Ran = l2Gated.length - l2Uncovered.length;
    out += `${l2Ran} of ${l2Gated.length} gated entrypoints ran (${percent(l2Ran, l2Gated.length)}). `;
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
  out += `## E2E reach coverage (TS)\n\n`;
  out += report.collectionComplete
    ? `${report.ts.length} files, ${tsHit} of ${tsLines} lines run (${percent(tsHit, tsLines)}). ${notLoaded.length} files run no line.\n\n`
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
 * @typedef {object} CommentRun
 * @property {string} [sha] The PR head that the run is for.
 * @property {string} [runId]
 * @property {string} [runUrl]
 */

/**
 * The sticky PR comment in GitHub markdown: the verdict, the changed code that the suites do not fully reach, and the
 * totals of each layer. It starts with a marker that holds the run id, so the comment job can find the comment and
 * tell which run wrote it. When the comment is longer than GitHub accepts, it gives counts in place of the
 * changed-code tables.
 * @param {MergeReport} report
 * @param {CommentRun} run
 * @returns {string}
 */
export function renderComment(report, run) {
  const full = comment(report, run, false);
  if (full.length <= COMMENT_LIMIT) {
    return full;
  }
  const compact = comment(report, run, true);
  return compact.length <= COMMENT_LIMIT ? compact : `${compact.slice(0, COMMENT_LIMIT)}\n\n…\n`;
}

/**
 * @param {MergeReport} report
 * @param {CommentRun} run
 * @param {boolean} compact Gives counts in place of the changed-code tables.
 * @returns {string}
 */
function comment(report, { sha, runId, runUrl }, compact) {
  const summaryLink = runUrl ? `The [run summary](${runUrl}) lists` : 'The run summary lists';
  let out = `<!-- e2e-reach-coverage run=${runId ?? ''} -->\n## E2E reach coverage\n\n${verdict(report)}`;
  const measured = [sha && `on ${code(sha.slice(0, 12))}`, runUrl && `in [run ${runId}](${runUrl})`].filter(Boolean);
  if (measured.length > 0) {
    out += `Measured ${measured.join(' ')}.\n\n`;
  }
  out += renderCollection(report);

  out += '### Changed code that the e2e suites do not fully reach\n\n';
  const diff = report.diff;
  if (!diff) {
    out += 'Changed-code comparison not requested.\n\n';
  } else {
    const base = code(diff.mergeBase.slice(0, 12));
    const rows = diff.changedUnits.length + diff.tsChanges.length + diff.gapChanges.length;
    if (rows === 0) {
      out += `No changed-code coverage gaps. Compared with ${base}.\n\n`;
    } else if (compact) {
      out += `Compared with ${base}. The tables are too long for a comment: ${diff.changedUnits.length} changed units, `;
      out += `${diff.tsChanges.length} changed TS files and ${diff.gapChanges.length} gap-list changes. `;
      out += `${summaryLink} them.\n\n`;
    } else {
      const { units, ts, gaps } = renderChanges(diff);
      out += `Compared with ${base}.\n\n${units}${ts}${gaps}`;
    }
  }

  const gated = report.units.filter(u => u.layer === 'l1' && u.gated);
  /** @param {UnitReport['status']} status */
  const count = status => gated.filter(u => u.status === status).length;
  out += '### Totals\n\n';
  out += `- Solidity: ${count('covered')} of ${gated.length} gated units covered `;
  out += `(${percent(count('covered'), gated.length)}), ${count('partial')} partial, `;
  out += `${count('uncovered')} uncovered, ${count('unmapped')} unmapped.\n`;
  const l2 = report.units.filter(u => u.layer === 'l2' && u.gated);
  if (l2.length > 0) {
    const ran = l2.filter(u => u.status !== 'uncovered').length;
    out += `- Noir: ${ran} of ${l2.length} gated entrypoints ran (${percent(ran, l2.length)}).\n`;
  }
  const tsLines = report.ts.reduce((sum, f) => sum + f.lines, 0);
  const tsHit = report.ts.reduce((sum, f) => sum + f.hit, 0);
  out += `- TS: ${tsHit} of ${tsLines} lines ran (${percent(tsHit, tsLines)}), in ${report.ts.length} files.\n\n`;
  out += `${summaryLink} every unit and file.\n`;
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
