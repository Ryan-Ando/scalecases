import test from 'node:test';
import assert from 'node:assert/strict';
import { selectCopy } from './adCopy.js';

test('duplicate LSS CA names follow the selected account in either order', () => {
  const templates = ['398928359758242','29300658139571561'].map(id => ({ name:'LSS CA', id, businessId:'act_'+id }));
  for (const t of templates) {
    assert.equal(selectCopy(templates,{accountId:t.id}), t);
    assert.equal(selectCopy([...templates].reverse(),{accountId:t.businessId}), t);
  }
  assert.equal(selectCopy(templates, {accountId:'other'}), undefined);
  assert.equal(selectCopy(templates, {accountId:'other'},templates[1].id),templates[1]);
  assert.equal(selectCopy([...templates,templates[0]],{accountId:templates[0].id}),undefined);
});
