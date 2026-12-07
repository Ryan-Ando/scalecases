export default function MvaSparkline({ points }) {
  const rows = (points || []).filter(point => point && Number.isFinite(point.hour));
  if (!rows.length) return <span style={{ color: 'var(--text-muted)' }}>—</span>;
  const width = 96;
  const height = 28;
  const max = Math.max(...rows.map(point => Number(point.spend) || 0), 1);
  const path = rows.map((point, index) => {
    const x = rows.length === 1 ? width / 2 : (index / (rows.length - 1)) * (width - 2) + 1;
    const y = height - ((Number(point.spend) || 0) / max) * (height - 4) - 2;
    return `${index ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-label="First 12 hours of spend">
      <path d={path} fill="none" stroke="#82d9a2" strokeWidth="1.5" />
    </svg>
  );
}
