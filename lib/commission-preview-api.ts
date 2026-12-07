import { activationReport } from './activation-api';
import { bucharestMonthKey } from './bucharest-month';
import { commissionPreviewAccess } from './commission-preview-access';
import { commissionQuarter, retentionCommission, type CommissionPreviewReport } from './commission-preview';
import { readDistributionRules } from './distribution-config';
import type { DistributionSales, DistributionSalesMonth } from './distribution-sales';
import { salesView } from './sales-server';
import { AppError, db, fail, response } from './server';
import { sqlQuery } from './sql-database';
import type { User } from './types';

async function previewAgents(user: User) {
  const access = commissionPreviewAccess(user);
  if (!access) fail(403, 'Grila pilot este disponibilă doar managerilor autorizați.');
  const selection = sqlQuery('read',
    `SELECT a.id, a.name, a.site_code FROM users a
     WHERE a.active=1 AND a.role='agent' AND a.id IN (SELECT value FROM json_each(?))
     AND (?=1 OR EXISTS (SELECT 1 FROM manager_agents m WHERE m.manager_id=? AND m.agent_id=a.id))
     ORDER BY a.name, a.id`,
    `SELECT a.id, a.name, a.site_code FROM application.users a
     WHERE a.active=1 AND a.role='agent' AND a.id IN (SELECT jsonb_array_elements_text($1::jsonb))
     AND ($2::integer=1 OR EXISTS (SELECT 1 FROM application.manager_agents m WHERE m.manager_id=$3 AND m.agent_id=a.id))
     ORDER BY a.name, a.id`);
  const result = await db().prepare(selection).bind(JSON.stringify(access.agentIds), Number(access.owner), user.id)
    .all<{id: string; name: string; site_code: string | null}>();
  return result.results;
}

function monthlyAccessories(source: DistributionSalesMonth | undefined): number | null {
  if (!source?.imported) return null;
  const groups = [source.groups.accessories, source.groups.varta, source.groups.scent];
  if (groups.some(group => group.missingValueRows || (group.valueCents !== 0 && group.valueExVat === undefined))) return null;
  return groups.reduce((sum, group) => sum + (group.valueExVat ?? 0), 0);
}

async function activationCount(user: User, id: string, month: string, provider: 'vodafone' | 'digi') {
  try {
    const report = await activationReport(user, new URLSearchParams({agentId: id, month, provider}), {omitFocus: true});
    return report.provider !== 'both' && report.available &&
      (report.coveredMonths?.includes(month) || report.months.some(entry => entry.month === month))
      ? report.totals.total : null;
  } catch (error) {
    if (error instanceof AppError && [403, 503].includes(error.status)) return null;
    throw error;
  }
}

export async function commissionPreviewResponse(req: Request, user: User, reportingUser: User, currentUser: () => Promise<User>, check: () => Promise<void>) {
  const agents = await previewAgents(user);
  const params = new URL(req.url).searchParams;
  const agentId = params.get('agentId');
  const rules = await readDistributionRules();
  const project = (id: string, site: string | null) => rules?.assignments.find(
    assignment => assignment.userId === id && assignment.siteCode.toUpperCase() === site?.trim().toUpperCase(),
  )?.projectId;
  if (!agentId) {
    await check();
    const currentAgents = await previewAgents(await currentUser());
    if (JSON.stringify(agents) !== JSON.stringify(currentAgents)) fail(409, 'Echipa s-a modificat. Reîncarcă grila.');
    return response({agents: agents.map(agent => ({id: agent.id, name: agent.name,
      vodafone: project(agent.id, agent.site_code) === 'vodafone_nord'}))});
  }

  const agent = agents.find(candidate => candidate.id === agentId);
  if (!agent) fail(404, 'Agentul nu este disponibil în grila pilot.');
  const month = params.get('month') ?? '';
  const currentMonth = bucharestMonthKey(new Date());
  if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month) || month > currentMonth) fail(400, 'Alege o lună validă.');

  const quarter = commissionQuarter(month);
  const months = quarter.months.filter(candidate => candidate <= currentMonth);
  const salesUrl = new URL(req.url);
  salesUrl.search = new URLSearchParams({agentId, month, months: months.join(',')}).toString();
  const vodafone = project(agent.id, agent.site_code) === 'vodafone_nord';
  const [sales, digi, vodafoneActivations] = await Promise.all([
    salesView(new Request(salesUrl, {signal: req.signal}), reportingUser, check),
    activationCount(reportingUser, agentId, month, 'digi'),
    vodafone ? activationCount(reportingUser, agentId, month, 'vodafone') : Promise.resolve(null),
  ]);
  const {distribution} = await sales.json() as {distribution: DistributionSales};
  const monthly = new Map((distribution.monthly ?? []).map(entry => [entry.month, monthlyAccessories(entry)]));
  const selected = monthly.get(month);
  const covered = [...monthly.values()].filter((value): value is number => value !== null);
  const netSales = selected == null ? null : Math.round(selected * 100);
  await check();
  const currentAgents = await previewAgents(await currentUser());
  const current = currentAgents.find(candidate => candidate.id === agentId);
  if (!current || current.site_code !== agent.site_code) fail(409, 'Accesul la grilă s-a modificat. Reîncarcă selecția.');
  await check();

  return response({
    retention: netSales === null ? null : {salesCents: netSales, commissionCents: retentionCommission(netSales)},
    quarter: {number: quarter.number, salesCents: Math.round(covered.reduce((sum, value) => sum + value, 0) * 100),
      imported: covered.length, months: quarter.months.length},
    digi, vodafone: vodafoneActivations,
  } satisfies CommissionPreviewReport);
}
