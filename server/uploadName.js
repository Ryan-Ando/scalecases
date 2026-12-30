export function uploadName(name, unique, state) {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot) : '';
  let base = dot > 0 ? name.slice(0, dot) : name;
  if (!state) return `${base}_${unique}${ext}`;
  const existing = base.match(/(?:^|[ _-])LSS[ _-]+([a-z]{2})$/i);
  if (existing && existing[1].toUpperCase() !== state)
    throw new Error('The file state differs from the campaign. Check the selected creative.');
  if (existing) base = base.slice(0, existing.index);
  return `${base}_${unique} LSS ${state}${ext}`;
}
