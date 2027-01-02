function detail(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(detail).filter(Boolean).join(' / ');
  if (!value || typeof value !== 'object') return '';
  return [value.error_user_title, value.error_user_msg, value.error, value.message, value.reason,
    value.details, value.code && 'code ' + value.code, value.error_subcode && 'subcode ' + value.error_subcode]
    .map(detail).filter(Boolean).join(' / ');
}

export function checkAdManage(path, method, response, json) {
  const copy = path === '/v1/manage/duplicate-adset';
  const results = json?.results ?? json?.data?.results;
  const row = results?.[0];
  const id = row?.newAdSetId;
  const failed = !response.ok || !json || json.success === false || (copy &&
    (!id || results.length !== 1 || row.success === false || row.error || json.error ||
      !/^\d+$/.test(id) || (typeof id === 'number' && !Number.isSafeInteger(id))));
  if (!failed) return copy ? { ...json, results } : json;
  const reason = detail(row?.error) || detail(row) || detail(json?.errors) || detail(json?.error)
    || detail(json?.data?.error) || detail(json?.message) || (copy ? 'No confirmed new ad set ID' : 'Request failed');
  const safe = reason.replace(/https?:\/\/\S+/gi, '[link]').replace(/(access_token=|Bearer )[^&\s]+/gi, '$1[hidden]').slice(0,700);
  throw new Error(`AdManage ${method} ${path.split('?')[0]} (HTTP ${response.status}): ${safe}`);
}
