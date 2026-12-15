// TradeAgent IV — one precise, Telegram-safe format for admin failure reports.
import { VERSION } from './config.js';
import { esc } from './utils.js';

const tehran = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function formatTehran(ts) {
  const p = Object.fromEntries(tehran.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} Asia/Tehran`;
}

function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
}

function makeRunContext(job, { trigger = 'manual', cron = null, scheduledTs = null, startedTs = Date.now() } = {}) {
  return { job, trigger, cron, scheduledTs, startedTs };
}

function childRun(run, job, startedTs = Date.now()) {
  return { ...(run || makeRunContext(job)), job, startedTs };
}

// Provider and exception text is untrusted: flatten it, remove credential-
// shaped values and URL queries, then let formatAdminReport HTML-escape it.
function safeReportText(value, max = 280) {
  let s = String(value ?? '').replace(/\s+/g, ' ').trim();
  s = s.replace(/https?:\/\/[^\s?#]+(?:\?[^\s#]*)?(?:#[^\s]*)?/gi, (u) => u.split(/[?#]/)[0]);
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]');
  s = s.replace(/\b(api[_-]?key|access[_-]?token|token|secret|password|authorization|x-goog-api-key)\b\s*[:=]\s*["']?[^\s,"'}]+/gi, '$1=[redacted]');
  s = s.replace(/\b(?:sk|gsk|AIza)[A-Za-z0-9_-]{12,}\b/g, '[redacted]');
  s = s.replace(/\b\d{8,10}:[A-Za-z0-9_-]{25,}\b/g, '[redacted]');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function formatAdminReport({ title, run, outcome, details = [], finishedTs = Date.now() }) {
  const r = run || makeRunContext('unknown');
  const scheduled = r.scheduledTs
    ? `${formatTehran(r.scheduledTs)} (${new Date(r.scheduledTs).toISOString()})`
    : 'none (manual run)';
  const clean = [...new Set(details.filter(Boolean).map((d) => safeReportText(d, 380)))];
  const cause = clean.find((d) => /^(validation errors?|error):/i.test(d)) || clean.find((d) => /^(source|status|pattern|KV):/i.test(d));
  const summary = [
    `⚠️ <b>${esc(safeReportText(title, 120))}</b>`,
    `${esc(safeReportText(r.job, 100))} · ${formatTehran(r.startedTs).slice(11, 19)} Tehran · ${esc(safeReportText(outcome, 160))}`,
    ...(cause ? [esc(cause)] : []),
  ];
  const context = [
    `version: v${VERSION}`,
    `job: ${safeReportText(r.job, 100)}`,
    `trigger: ${r.trigger === 'scheduled' ? `scheduled cron (${r.cron || 'unknown'})` : 'manual'}`,
    `scheduled slot: ${scheduled}`,
    `started: ${formatTehran(r.startedTs)} (${new Date(r.startedTs).toISOString()})`,
    `finished: ${formatTehran(finishedTs)} (${new Date(finishedTs).toISOString()})`,
    `duration: ${formatDuration(finishedTs - r.startedTs)}`,
    `outcome: ${safeReportText(outcome, 160)}`,
    ...clean.filter((d) => d !== cause),
  ].map((d) => `• ${esc(d)}`);
  const render = (lines) => [...summary, `<blockquote expandable>${lines.join('\n')}</blockquote>`].join('\n');
  let lines = context;
  if (render(lines).length > 3900) {
    const kept = [...lines];
    while (kept.length > 10 && render([...kept.slice(0, 8), '• … middle details omitted for Telegram length …', ...kept.slice(8)]).length > 3900) kept.splice(8 + Math.floor((kept.length - 8) / 2), 1);
    lines = [...kept.slice(0, 8), '• … middle details omitted for Telegram length …', ...kept.slice(8)];
  }
  return render(lines);
}

export { formatTehran, formatDuration, makeRunContext, childRun, safeReportText, formatAdminReport };
