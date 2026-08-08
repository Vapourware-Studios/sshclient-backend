import './env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BINARY_HEADER_BYTES,
  FrameType,
  PROTOCOL_VERSION,
  parseFrameHeader,
} from '../src/realtime/protocol.js';

function frame({
  version = PROTOCOL_VERSION,
  type = FrameType.output,
  memberId = 0,
  seq = 0n,
  payloadBytes = 4,
}: {
  version?: number;
  type?: number;
  memberId?: number;
  seq?: bigint;
  payloadBytes?: number;
} = {}): Buffer {
  const buf = Buffer.alloc(BINARY_HEADER_BYTES + payloadBytes);
  buf.writeUInt8(version, 0);
  buf.writeUInt8(type, 1);
  buf.writeUInt16BE(memberId, 2);
  buf.writeBigUInt64BE(seq, 4);
  return buf;
}

test('parses a well-formed header', () => {
  const header = parseFrameHeader(frame({ type: FrameType.input, memberId: 7, seq: 9007199254740993n }));
  assert.deepEqual(header, {
    version: PROTOCOL_VERSION,
    type: FrameType.input,
    memberId: 7,
    seq: 9007199254740993n,
  });
});

test('rejects an unknown protocol version', () => {
  assert.equal(parseFrameHeader(frame({ version: 2 })), null);
});

test('rejects an unknown frame type', () => {
  assert.equal(parseFrameHeader(frame({ type: 99 })), null);
});

test('rejects a header with no payload behind it', () => {
  assert.equal(parseFrameHeader(frame({ payloadBytes: 0 })), null);
  assert.equal(parseFrameHeader(Buffer.alloc(4)), null);
});
