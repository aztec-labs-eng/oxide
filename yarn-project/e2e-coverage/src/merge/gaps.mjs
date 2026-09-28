import { STATUS_ORDER } from './status.mjs';

/**
 * @typedef {import('./status.mjs').UnitStatus} UnitStatus
 * @typedef {import('./status.mjs').UnitReport} UnitReport
 * @typedef {object} GapEntry
 * @property {string} unit
 * @property {Exclude<UnitStatus, 'covered'>} status The worst status the unit may have.
 * @property {string} reason
 * @property {number} line The line in the gap list.
 * @typedef {object} GapList
 * @property {Map<string, GapEntry>} entries
 * @property {string[]} problems Lines that cannot be parsed, duplicates, and missing or TODO reasons.
 * @typedef {object} GapFinding
 * @property {string} unit
 * @property {string} message
 * @property {UnitReport} [report]
 */

const GAP_STATUSES = new Set(['partial', 'uncovered', 'unmapped']);

/** The header of a gap list that `write-gaps` writes. */
export const GAP_LIST_HEADER = `# E2E coverage gap list.
#
# Each line gives one production unit that the e2e suites do not fully reach, and the worst status it may have:
#   <unit> <partial|uncovered|unmapped>  # <reason>
# A unit that is not in this list must be covered. The order is covered < partial < uncovered = unmapped.
# A reason is required. A reason that starts with "TODO" fails the check.
# A reason that starts with "canary:" pins the exact status. The canary shows that the collector still records
# only what runs.
`;

/**
 * Parses a gap list.
 * @param {string} text
 * @returns {GapList}
 */
export function parseGaps(text) {
  /** @type {Map<string, GapEntry>} */
  const entries = new Map();
  /** @type {string[]} */
  const problems = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) {
      return;
    }
    const hash = line.indexOf(' #');
    const left = (hash >= 0 ? line.slice(0, hash) : line).trim();
    const reason = hash >= 0 ? line.slice(hash + 2).trim() : '';
    const split = left.lastIndexOf(' ');
    const unit = split > 0 ? left.slice(0, split).trim() : '';
    const status = split > 0 ? left.slice(split + 1) : '';
    if (!unit || !GAP_STATUSES.has(status)) {
      problems.push(`gap list line ${i + 1}: expected "<unit> <partial|uncovered|unmapped>  # <reason>"`);
      return;
    }
    if (entries.has(unit)) {
      problems.push(`gap list line ${i + 1}: ${unit} is listed twice`);
      return;
    }
    if (reason === '' || /^todo\b/i.test(reason)) {
      problems.push(`gap list line ${i + 1}: ${unit} needs a reason`);
    }
    entries.set(unit, { unit, status: /** @type {GapEntry['status']} */ (status), reason, line: i + 1 });
  });
  return { entries, problems };
}

/**
 * Checks every gated unit against the gap list.
 * @param {UnitReport[]} reports
 * @param {GapList} gaps
 * @returns {{ failures: GapFinding[], notices: GapFinding[] }}
 */
export function evaluateGaps(reports, gaps) {
  /** @type {GapFinding[]} */
  const failures = gaps.problems.map(message => ({ unit: '', message }));
  /** @type {GapFinding[]} */
  const notices = [];
  const byId = new Map(reports.map(r => [r.id, r]));
  for (const report of reports) {
    if (!report.gated || report.status === 'unknown') {
      continue;
    }
    const entry = gaps.entries.get(report.id);
    const allowed = entry?.status ?? 'covered';
    if (entry?.reason.startsWith('canary:') && report.status !== entry.status) {
      failures.push({ unit: report.id, report, message: `canary is ${report.status}, pinned to ${entry.status}` });
    } else if (STATUS_ORDER[report.status] > STATUS_ORDER[allowed]) {
      failures.push({ unit: report.id, report, message: `is ${report.status}, allowed ${allowed}` });
    } else if (entry && STATUS_ORDER[report.status] < STATUS_ORDER[allowed]) {
      notices.push({
        unit: report.id,
        report,
        message: `is ${report.status}, better than ${allowed}: tighten the entry`,
      });
    }
  }
  for (const entry of gaps.entries.values()) {
    const report = byId.get(entry.unit);
    if (!report) {
      failures.push({ unit: entry.unit, message: `gap list line ${entry.line}: no such unit; remove the entry` });
    } else if (!report.gated) {
      failures.push({
        unit: entry.unit,
        message: `gap list line ${entry.line}: the unit is not gated; remove the entry`,
      });
    }
  }
  return { failures, notices };
}

/**
 * Builds a gap list from the unit reports of several complete runs. The worst status of each unit is kept. An
 * existing reason is kept. A unit whose status differs between runs gets "unstable: ...". Any other new entry gets
 * "TODO: reason", which the check rejects until a person writes the reason.
 * @param {UnitReport[][]} runs
 * @param {GapList} current
 * @returns {string}
 */
export function writeGaps(runs, current) {
  /** @type {Map<string, UnitStatus[]>} */
  const statuses = new Map();
  for (const run of runs) {
    for (const report of run) {
      if (report.status === 'unknown') {
        throw new Error('Cannot build a gap list from incomplete coverage');
      }
      if (report.gated) {
        statuses.set(report.id, [...(statuses.get(report.id) ?? []), report.status]);
      }
    }
  }
  /** @type {string[]} */
  const lines = [];
  for (const [unit, seen] of [...statuses].sort(([a], [b]) => a.localeCompare(b))) {
    const worst = seen.reduce((a, b) => (STATUS_ORDER[b] > STATUS_ORDER[a] ? b : a));
    const entry = current.entries.get(unit);
    if (worst === 'covered' && !entry?.reason.startsWith('canary:')) {
      continue;
    }
    const distinct = [...new Set(seen)];
    const keep = entry && entry.reason !== '' && !/^todo\b/i.test(entry.reason);
    const reason = keep ? entry.reason : distinct.length > 1 ? `unstable: ${distinct.join(', ')}` : 'TODO: reason';
    const status = entry?.reason.startsWith('canary:') ? entry.status : worst;
    lines.push(`${unit} ${status}  # ${reason}`);
  }
  return `${GAP_LIST_HEADER}\n${lines.join('\n')}\n`;
}
