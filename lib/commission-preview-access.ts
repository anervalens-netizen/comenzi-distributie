import type { User } from './types';

const accountIds = (value: string | undefined) => [...new Set((value || '').split(',').map(id => id.trim()).filter(Boolean))];

export function commissionPreviewAccess(user: Pick<User, 'id' | 'role' | 'active' | 'mustChangePassword'>) {
  const agentIds = accountIds(process.env.MOBIUP_COMMISSION_PREVIEW_AGENT_IDS);
  const ownerId = process.env.MOBIUP_COMMISSION_PREVIEW_OWNER_ID?.trim();
  if (user.role !== 'manager' || user.active === 0 || user.mustChangePassword || !ownerId ||
    !agentIds.length || agentIds.length > 32) return null;
  const owner = user.id === ownerId;
  if (!owner && !accountIds(process.env.MOBIUP_COMMISSION_PREVIEW_MANAGER_IDS).includes(user.id)) return null;
  return { owner, agentIds };
}

export function commissionPreviewProfile(user: User): User {
  return commissionPreviewAccess(user) ? {...user, canPreviewCommissionGrid: true} : user;
}
