/** Extra inbox delivery only. Never include this account in an approver snapshot. */
export type NotificationTarget = {recipientId: string; eventKey: string; copy: boolean};

const observerId = () => process.env.MOBIUP_NOTIFICATION_MANAGER_ID?.trim() || '';
export const copyRecipientSql = "recipient.role='manager' AND recipient.manager_scope='global'";

export function notificationTargets(ids: readonly string[], eventKey: string, includeCopy = true): NotificationTarget[] {
  const targets = [...new Set(ids)].map(recipientId => ({recipientId, eventKey, copy: false}));
  const observer = observerId();
  if (includeCopy && observer && !ids.includes(observer)) {
    targets.push({recipientId: observer, eventKey: 'observer:' + eventKey, copy: true});
  }
  return targets;
}

// Keep the configured ID a bound value. The SQL branch below contains only constants.
export function copyScope(recipientId: string, postgres: boolean): string {
  if (!recipientId || recipientId !== observerId()) return 'FALSE';
  const schema = postgres ? '"application".' : '';
  return `(${copyRecipientSql} AND (
    (n.category='order' AND n.target_type='order-approval' AND EXISTS (
      SELECT 1 FROM ${schema}order_limit_approvals a WHERE a.id=n.target_id
    )) OR
    (n.category='leave' AND n.target_type='leave' AND EXISTS (
      SELECT 1 FROM ${schema}leave_requests lr JOIN ${schema}users applicant ON applicant.id=lr.agent_id
      WHERE lr.id=n.target_id AND applicant.role='agent'
    ))
  ))`;
}
