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
  const head = [
    `⚠️ <b>${esc(safeReportText(title, 120))}</b>`,
    `• version: v${VERSION}`,
    `• job: ${esc(safeReportText(r.job, 100))}`,
    `• trigger: ${r.trigger === 'scheduled' ? `scheduled cron (${esc(r.cron || 'unknown')})` : 'manual'}`,
    `• scheduled slot: ${scheduled}`,
    `• started: ${formatTehran(r.startedTs)} (${new Date(r.startedTs).toISOString()})`,
    `• finished: ${formatTehran(finishedTs)} (${new Date(finishedTs).toISOString()})`,
    `• duration: ${formatDuration(finishedTs - r.startedTs)}`,
    `• outcome: ${esc(safeReportText(outcome, 160))}`,
  ];
  const lines = details.filter(Boolean).map((d) => `• ${esc(safeReportText(d, 380))}`);
  let text = [...head, ...lines].join('\n');
  // Telegram's text limit is 4096. Keep the context and the beginning/end
  // of the diagnosis (the end carries fallback/final-budget evidence).
  if (text.length > 3900) {
    const kept = [...lines];
    while (kept.length > 2 && [...head, ...kept.slice(0, Math.ceil(kept.length / 2)), '• … middle details omitted for Telegram length …', ...kept.slice(Math.ceil(kept.length / 2))].join('\n').length > 3900) {
      kept.splice(Math.floor(kept.length / 2), 1);
    }
    const half = Math.ceil(kept.length / 2);
    text = [...head, ...kept.slice(0, half), '• … middle details omitted for Telegram length …', ...kept.slice(half)].join('\n').slice(0, 3900);
  }
  return text;
}

export { formatTehran, formatDuration, makeRunContext, childRun, safeReportText, formatAdminReport };
