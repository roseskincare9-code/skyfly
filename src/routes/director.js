// Cloudy Command Center: connections (verified status and Cloudy's permission per connection), agents, pending
// approvals, tasks, recent activity, headline numbers and the conversation where the owner instructs Cloudy.
import { cloudyAllowance } from '../services/entitlements.js';
import { Router } from 'express';
import { asyncHandler } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { CloudyError, cloudyProvider } from '../services/cloudy.js';
import { AGENTS, CONNECTORS, PLANNED, LEVELS, LEVEL_LABELS, toolList, connectorStatuses, setLevel, pendingWork, direct } from '../services/director.js';
import { periodSummary } from '../services/analytics.js';

export function directorRoutes({ pool, config }) {
  const router = Router({ mergeParams: true });
  const id = (v) => (/^\d{1,18}$/.test(String(v ?? '')) ? String(v) : null);

  async function render(req, res, { error = null, notice = null, steps = null, status = 200 } = {}) {
    const b = req.business.id;
    const [connections, pending, summary, { rows: activity }, { rows: messages }, { rows: agentUse }, { rows: [running] }] = await Promise.all([
      connectorStatuses(pool, b, config), pendingWork(pool, b), periodSummary(pool, b, 7),
      pool.query('SELECT source, agent, tool, level, outcome, summary, created_at FROM cloudy_activity WHERE business_id = $1 ORDER BY id DESC LIMIT 25', [b]),
      pool.query("SELECT role, content, created_at FROM ad_messages WHERE business_id = $1 AND topic = 'director' ORDER BY id DESC LIMIT 6", [b]),
      pool.query("SELECT agent, count(*)::int AS n FROM cloudy_activity WHERE business_id = $1 AND created_at > now() - interval '30 days' GROUP BY agent", [b]),
      pool.query(`SELECT (SELECT count(*) FROM email_automations WHERE business_id = $1 AND status = 'active')::int AS email,
                         (SELECT count(*) FROM research_reports WHERE business_id = $1 AND status = 'running')::int AS research,
                         (SELECT count(*) FROM campaign_strategies WHERE business_id = $1 AND status = 'running')::int AS strategy,
                         (SELECT count(*) FROM ad_builds WHERE business_id = $1 AND status = 'launched')::int AS campaigns`, [b]),
    ]);
    const tools = toolList();
    res.set('Cache-Control', 'no-store');
    res.status(status).render('cloudy-director', {
      active: 'cloudy', connections, planned: PLANNED, pending, summary, activity, messages: messages.reverse(), running, error, notice, steps,
      agents: Object.entries(AGENTS).map(([k, a]) => ({ key: k, ...a, tools: tools.filter((t) => t.agent === k).map((t) => `${t.name} (${t.level})`), uses: agentUse.find((u) => u.agent === k)?.n ?? 0 })),
      LEVELS, LEVEL_LABELS, isOwner: req.role === 'owner', engine: cloudyProvider(config), cloudyToday: await cloudyAllowance(pool, req.business.id),
    });
  }

  router.get('/', asyncHandler((req, res) => render(req, res, { notice: req.query.notice ? String(req.query.notice).slice(0, 200) : null })));

  // The owner's instruction: Cloudy picks the tools and agents, then answers. Every tool use is in the activity log.
  router.post('/ask', asyncHandler(async (req, res) => {
    try {
      const { steps } = await direct(pool, config, { businessId: req.business.id, userId: req.session.userId, message: req.body.message });
      return render(req, res, { steps });
    } catch (err) {
      if (err instanceof CloudyError) return render(req, res, { error: err.message, status: err.status >= 500 ? 502 : err.status });
      throw err;
    }
  }));

  // What Cloudy may do per connection: only the owner decides.
  router.post('/permissions', asyncHandler(async (req, res) => {
    if (req.role !== 'owner') return render(req, res, { error: 'Only the business owner can change what Cloudy may do.', status: 403 });
    const connector = String(req.body.connector ?? '');
    const level = String(req.body.level ?? '');
    if (!CONNECTORS[connector] || !LEVELS.includes(level)) return render(req, res, { error: 'Unknown connection or level.', status: 400 });
    await setLevel(pool, { businessId: req.business.id, userId: req.session.userId, connector, level });
    await audit(pool, req, { action: 'cloudy.permission_changed', businessId: req.business.id, details: { connector, level } });
    res.redirect(`${res.locals.base}/cloudy?notice=${encodeURIComponent(`${CONNECTORS[connector].name}: Cloudy may now ${LEVEL_LABELS[level].toLowerCase()}.`)}`);
  }));

  router.post('/tasks', asyncHandler(async (req, res) => {
    const title = String(req.body.title ?? '').trim().slice(0, 200);
    if (!title) return render(req, res, { error: 'Give the task a title.', status: 400 });
    const days = Number.parseInt(req.body.due_in_days, 10);
    await pool.query(
      `INSERT INTO cloudy_tasks (business_id, title, details, due_at, created_by) VALUES ($1, $2, $3, CASE WHEN $4::int IS NULL THEN NULL ELSE now() + make_interval(days => $4::int) END, $5)`,
      [req.business.id, title, String(req.body.details ?? '').trim().slice(0, 2000) || null, Number.isFinite(days) && days >= 0 && days <= 365 ? days : null, req.session.userId]);
    res.redirect(`${res.locals.base}/cloudy?notice=Task+added.`);
  }));
  router.post('/tasks/:taskId/:action(done|cancel)', asyncHandler(async (req, res) => {
    if (!id(req.params.taskId)) return res.status(404).render('error', { message: 'Task not found.' });
    const { rowCount } = await pool.query(
      "UPDATE cloudy_tasks SET status = $3, completed_at = now(), updated_at = now() WHERE id = $1 AND business_id = $2 AND status = 'open'",
      [req.params.taskId, req.business.id, req.params.action === 'done' ? 'done' : 'cancelled']);
    if (!rowCount) return res.status(404).render('error', { message: 'Task not found.' });
    res.redirect(`${res.locals.base}/cloudy`);
  }));

  return router;
}
