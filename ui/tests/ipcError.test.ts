import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatLlmError, ipcErrorMessage } from '../src/lib/ipcError.ts';

describe('ipcErrorMessage and formatLlmError', () => {
  it('extracts human-readable messages and avoids [object Object]', () => {
    assert.equal(ipcErrorMessage('连接超时'), '连接超时');
    assert.equal(ipcErrorMessage({ message: '鉴权失败' }), '鉴权失败');
    assert.equal(
      ipcErrorMessage({ provider_message: 'invalid_api_key' }),
      'invalid_api_key',
    );
    assert.notEqual(
      ipcErrorMessage({ message: 'rate limited' }),
      '[object Object]',
    );
  });

  it('appends HTTP status and request_id when present', () => {
    assert.equal(
      formatLlmError({
        message: '请求过于频繁',
        status: 429,
        request_id: 'req-abc',
      }),
      '请求过于频繁（HTTP 429 · request_id: req-abc）',
    );
    assert.equal(formatLlmError('普通错误'), '普通错误');
  });
});
