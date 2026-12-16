type PlanDraft = Record<string, string[]>;

// A server version belongs in the weekly response. Keeping a copy in the
// draft would hide later server changes and count as an unsaved edit.
export function resolvePlanDraft(
  draft: PlanDraft,
  date: string,
  choice: 'local' | 'remote',
  stops: string[],
): PlanDraft {
  const next = { ...draft };
  if (choice === 'local') next[date] = stops;
  else delete next[date];
  return next;
}
