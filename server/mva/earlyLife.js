export function median(values) {
  const xs = (values || []).filter(value => value != null && Number.isFinite(value)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

export function summarizeSeries(points) {
  const rows = (points || []).filter(point => point && Number.isFinite(point.hour)).slice().sort((a, b) => a.hour - b.hour);
  if (!rows.length) return null;
  const end = rows[rows.length - 1];
  const hours = end.hour || 0;
  const impressions = Number(end.impressions) || 0;
  const spend = Number(end.spend) || 0;
  const clicks = Number(end.clicks) || 0;
  const uniqueClicks = end.uniqueClicks == null ? null : Number(end.uniqueClicks) || 0;
  return {
    hours,
    spend,
    impressions,
    cpm: impressions > 0 ? (spend / impressions) * 1000 : null,
    ctr: impressions > 0 ? (clicks / impressions) * 100 : null,
    cpulc: uniqueClicks > 0 ? spend / uniqueClicks : null,
    velocity: hours > 0 ? spend / hours : null,
    leads: Number(end.leads) || 0,
  };
}

export function ctrDecay(points) {
  const rows = (points || []).filter(point => point && Number.isFinite(point.hour)).slice().sort((a, b) => a.hour - b.hour);
  if (rows.length < 2) return null;
  const at = (hour) => {
    let chosen = rows[0];
    for (const row of rows) {
      if (Math.abs(row.hour - hour) < Math.abs(chosen.hour - hour)) chosen = row;
    }
    return chosen;
  };
  const sliceRate = (from, to) => {
    const a = at(from);
    const b = at(to);
    const impressions = (Number(b.impressions) || 0) - (Number(a.impressions) || 0);
    const clicks = (Number(b.clicks) || 0) - (Number(a.clicks) || 0);
    if (impressions <= 0) return null;
    return (clicks / impressions) * 100;
  };
  const early = sliceRate(0, 3);
  const late = sliceRate(9, 12);
  if (early == null || late == null) return null;
  return early - late;
}

function ratioFlag(metric, scope, value, baseline, config) {
  if (baseline == null || baseline === 0 || value == null || !Number.isFinite(value)) return null;
  const ratio = value / baseline;
  if (ratio >= config.baseline.high || ratio <= config.baseline.low) {
    return { metric, scope, value, baseline, ratio, high: config.baseline.high, low: config.baseline.low };
  }
  return null;
}

export function baselineMedians(history, ad) {
  const others = (history || []).filter(item => item && item.adId !== ad.adId);
  const minSamples = ad.minSamples || 0;
  const stateSet = others.filter(item => item.state && item.state === ad.state);
  const creativeSet = others.filter(item => item.creativeKey && item.creativeKey === ad.creativeKey);
  const pack = (rows) => ({
    cpm: median(rows.map(row => row.cpm)),
    ctr: median(rows.map(row => row.ctr)),
    cpulc: median(rows.map(row => row.cpulc)),
    velocity: median(rows.map(row => row.velocity)),
    leads: median(rows.map(row => row.leads)),
    samples: rows.length,
  });
  return {
    state: pack(stateSet.length >= minSamples ? stateSet : []),
    creative: pack(creativeSet.length >= minSamples ? creativeSet : []),
  };
}

export function stampEarly(seriesByAd, ads, leadCounts, now) {
  const next = { ...(seriesByAd || {}) };
  for (const ad of ads || []) {
    if (!ad.createdTime) continue;
    const hours = (now.getTime() - new Date(ad.createdTime).getTime()) / 3600000;
    if (!Number.isFinite(hours) || hours < 0 || hours > 12) continue;
    const metrics = ad.metrics?.d3 || {};
    const point = {
      hour: Math.round(hours * 10) / 10,
      spend: Number(metrics.spend) || 0,
      impressions: Number(metrics.impressions) || 0,
      clicks: Number(metrics.clicks) || 0,
      uniqueClicks: metrics.uniqueClicks == null ? null : Number(metrics.uniqueClicks) || 0,
      videoViews: metrics.videoViews == null ? null : Number(metrics.videoViews) || 0,
      leads: leadCounts[ad.id] || 0,
    };
    const series = (next[ad.id] || []).filter(item => Math.abs(item.hour - point.hour) > 0.4);
    series.push(point);
    next[ad.id] = series.sort((a, b) => a.hour - b.hour);
  }
  return next;
}

export function flagBaseline(summary, medians, config) {
  if (!summary || summary.hours < config.baseline.minHours) return [];
  const flags = [];
  for (const metric of ['cpm', 'ctr', 'cpulc', 'velocity', 'leads']) {
    for (const scope of ['state', 'creative']) {
      if ((medians?.[scope]?.samples || 0) < (config.baseline.minSamples || 0)) continue;
      const flag = ratioFlag(metric, scope, summary[metric], medians?.[scope]?.[metric], config);
      if (flag) flags.push({ ...flag, samples: medians[scope].samples });
    }
  }
  return flags;
}
