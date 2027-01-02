import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { sliceUtf8Prefix } from '../../src/tools/utf8.ts';

test('sliceUtf8Prefix 处理 ASCII 与长度不超过上限', () => {
  const buffer = Buffer.from('abcdef', 'utf8');
  assert.equal(sliceUtf8Prefix(buffer, 0).toString('utf8'), '');
  assert.equal(sliceUtf8Prefix(buffer, 3).toString('utf8'), 'abc');
  assert.equal(sliceUtf8Prefix(buffer, 6).toString('utf8'), 'abcdef');
  assert.equal(sliceUtf8Prefix(buffer, 10).toString('utf8'), 'abcdef');
});

test('sliceUtf8Prefix 在 2/3/4 字节字符边界安全截断且不产生 U+FFFD', () => {
  // 2 字节字符「é」占 2 字节
  const twoByte = Buffer.from('aé', 'utf8');
  assert.equal(sliceUtf8Prefix(twoByte, 2).toString('utf8'), 'a');
  assert.equal(sliceUtf8Prefix(twoByte, 3).toString('utf8'), 'aé');

  // 3 字节字符「中」占 3 字节
  const threeByte = Buffer.from('a中b', 'utf8');
  assert.equal(sliceUtf8Prefix(threeByte, 2).toString('utf8'), 'a');
  assert.equal(sliceUtf8Prefix(threeByte, 3).toString('utf8'), 'a');
  assert.equal(sliceUtf8Prefix(threeByte, 4).toString('utf8'), 'a中');

  // 4 字节字符「😀」占 4 字节
  const fourByte = Buffer.from('a😀', 'utf8');
  for (const maxBytes of [2, 3, 4]) {
    const result = sliceUtf8Prefix(fourByte, maxBytes).toString('utf8');
    assert.equal(result, 'a');
    assert.equal(result.includes('\uFFFD'), false);
  }
  assert.equal(sliceUtf8Prefix(fourByte, 5).toString('utf8'), 'a😀');
});
