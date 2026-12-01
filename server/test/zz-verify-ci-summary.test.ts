import assert from 'node:assert/strict';
import test from 'node:test';
test('مؤقت: هذا الاختبار مقصود أن يفشل للتأكد من ملخّص CI', () => {
  assert.equal('actual-value', 'expected-value', 'the CI summary must show this assertion');
});
