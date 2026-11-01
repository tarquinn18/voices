import assert from 'node:assert/strict';
import test from 'node:test';
import { SignalResponse, TrickleRequest, SessionDescription } from '@livekit/protocol';
import { localCandidate, localSignalResponse } from '../server/localSignaling.js';

const candidate = 'candidate:1 1 udp 2130706431 203.0.113.1 7882 typ host';
test('local media mapping changes only the exact public UDP candidate address', () => {
  assert.equal(localCandidate(candidate, '203.0.113.1', '192.168.1.10'), candidate.replace('203.0.113.1', '192.168.1.10'));
  assert.equal(localCandidate(candidate.replace('203.0.113.1', '203.0.113.11'), '203.0.113.1', '192.168.1.10'), candidate.replace('203.0.113.1', '203.0.113.11'));
  assert.equal(localCandidate(candidate.replace('udp', 'tcp'), '203.0.113.1', '192.168.1.10'), candidate.replace('udp', 'tcp'));
});
test('binary trickle retains transport target and candidate metadata', () => {
  const input = new SignalResponse({message:{case:'trickle',value:new TrickleRequest({target:1,candidateInit:JSON.stringify({candidate,sdpMid:'0',sdpMLineIndex:0})})}});
  const result = SignalResponse.fromBinary(localSignalResponse(input.toBinary(), '203.0.113.1', '192.168.1.10'));
  assert.equal(result.message.case, 'trickle');
  if (result.message.case !== 'trickle') return;
  assert.equal(result.message.value.target, 1);
  assert.deepEqual(JSON.parse(result.message.value.candidateInit), {candidate:candidate.replace('203.0.113.1','192.168.1.10'),sdpMid:'0',sdpMLineIndex:0});
});
test('SDP mapping preserves fingerprints, credentials and CRLF', () => {
  const sdp = `v=0\r\na=ice-pwd:203.0.113.1\r\na=${candidate}\r\na=fingerprint:sha-256 AA:BB\r\n`;
  const input = new SignalResponse({message:{case:'offer',value:new SessionDescription({sdp,type:'offer'})}});
  const result = SignalResponse.fromBinary(localSignalResponse(input.toBinary(),'203.0.113.1','192.168.1.10'));
  assert.equal(result.message.case,'offer');
  if (result.message.case !== 'offer') return;
  assert.equal(result.message.value.sdp,sdp.replace(`a=${candidate}`,`a=${candidate.replace('203.0.113.1','192.168.1.10')}`));
});
