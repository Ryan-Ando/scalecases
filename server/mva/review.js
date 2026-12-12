// Compare successive published runs, never intermediate publishes of the same pull.
export function addReviewHistory(dashboard, previous) {
  const comparable = previous?.generatedAt && previous.ruleVersion === dashboard.ruleVersion
    && previous.generatedAt < dashboard.generatedAt;
  const before = new Map((comparable ? previous.adsets : [])?.map(row => [row.id, row]));
  dashboard.comparedAt = comparable ? previous.generatedAt : null;
  for (const row of dashboard.adsets) {
    const old = before.get(row.id);
    const samples = old?.reviewHistory || [];
    row.reviewHistory = samples;
    row.previousAction = null;
    if (row.hyrosStatus !== 'ready') continue;
    if (old?.hyrosStatus === 'ready') row.previousAction = old.action;
    const { spend, cpl } = row.windows.d3;
    const d5 = row.windows.d5 && { spend: row.windows.d5.spend, cpl: row.windows.d5.cpl };
    row.reviewHistory = [...samples, { at: dashboard.generatedAt, action: row.action, spend, cpl, d5 }].slice(-18);
  }
}
