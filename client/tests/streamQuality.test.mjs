import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_STREAM_QUALITY,
  STREAM_QUALITY_OPTIONS,
  getCaptureConstraints,
  getAdaptiveVideoBitrateAllocations,
  getVideoEncodingParameters,
  resolveStreamQuality,
} from '../src/streamQuality.mjs';

test('stream quality: default capture starts at the highest existing preset with a bounded internal budget', () => {
  const constraints = getCaptureConstraints();
  const encoding = getVideoEncodingParameters({}, 3);

  assert.deepEqual(constraints.video.width, { ideal: 1920, max: 1920 });
  assert.deepEqual(constraints.video.height, { ideal: 1080, max: 1080 });
  assert.deepEqual(constraints.video.frameRate, { ideal: 60, max: 60 });
  assert.equal(encoding.maxBitrate, Math.floor(16_000_000 / 3));
  assert.ok(STREAM_QUALITY_OPTIONS.bitrates.includes(4_000_000));
  assert.equal(DEFAULT_STREAM_QUALITY.resolution, '1080p');
  assert.equal(DEFAULT_STREAM_QUALITY.fps, 60);
  assert.equal(DEFAULT_STREAM_QUALITY.bitrate, 16_000_000);
  assert.equal(DEFAULT_STREAM_QUALITY.adaptiveQuality, true);
  assert.equal(DEFAULT_STREAM_QUALITY.contentType, 'motion');
  assert.equal(resolveStreamQuality().contentType, 'motion');
  assert.equal(encoding.degradationPreference, 'maintain-framerate');
});

test('stream quality: maps all supported resolutions and frame rates to capture constraints', () => {
  const expected = {
    '576p': [1024, 576],
    '720p': [1280, 720],
    '1080p': [1920, 1080],
  };
  for (const [resolution, [width, height]] of Object.entries(expected)) {
    for (const fps of STREAM_QUALITY_OPTIONS.fps) {
      const constraints = getCaptureConstraints({ resolution, fps, shareAudio: false });
      assert.deepEqual(constraints.video.width, { ideal: width, max: width });
      assert.deepEqual(constraints.video.height, { ideal: height, max: height });
      assert.deepEqual(constraints.video.frameRate, { ideal: fps, max: fps });
      assert.equal(constraints.audio, false);
    }
  }
});

test('stream quality: resolves the legacy resolution key used by channel sharing', () => {
  const quality = resolveStreamQuality({ resolucao: '720p', fps: 24, bitrate: 8_000_000 });
  assert.equal(quality.resolution, '720p');
  assert.equal(quality.fps, 60);
  assert.equal(quality.bitrate, 8_000_000);
  assert.deepEqual(getCaptureConstraints({ resolucao: '720p', fps: 24 }).video, {
    width: { ideal: 1280, max: 1280 },
    height: { ideal: 720, max: 720 },
    frameRate: { ideal: 60, max: 60 },
  });
});

test('stream quality: unfiltered system audio is never requested even by legacy callers', () => {
  assert.equal(getCaptureConstraints({ shareAudio: true }).audio, false);
  assert.equal(getCaptureConstraints({ shareAudio: true, ignoreDiscordAudio: false }).audio, false);
  assert.equal(resolveStreamQuality({ ignoreDiscordAudio: false }).ignoreDiscordAudio, true);
  assert.equal(getCaptureConstraints({ shareAudio: false }).audio, false);
  assert.equal(getCaptureConstraints({ shareAudio: true, ignoreDiscordAudio: true }).audio, false);
});

test('stream quality: invalid values fall back to safe defaults', () => {
  const constraints = getCaptureConstraints({ resolution: '8k', fps: 250, shareAudio: true });
  assert.deepEqual(constraints.video.width, { ideal: 1920, max: 1920 });
  assert.deepEqual(constraints.video.height, { ideal: 1080, max: 1080 });
  assert.deepEqual(constraints.video.frameRate, { ideal: 60, max: 60 });
});

test('stream quality: divides adaptive bitrate budget among active viewers', () => {
  const adaptive = getVideoEncodingParameters({ bitrate: 8_000_000, adaptiveQuality: true, contentType: 'detail' }, 4);
  assert.equal(adaptive.maxBitrate, 2_000_000);
  assert.equal(adaptive.degradationPreference, 'maintain-resolution');
  const motion = getVideoEncodingParameters({ bitrate: 4_000_000, adaptiveQuality: false, contentType: 'motion' }, 4);
  assert.equal(motion.maxBitrate, 4_000_000);
  assert.equal(motion.degradationPreference, 'maintain-framerate');
  assert.equal(getVideoEncodingParameters({ bitrate: 16_000_000, adaptiveQuality: true }, 4).maxBitrate, 4_000_000);
});

test('stream quality: adaptive room allocations start with a conservative equal aggregate share', () => {
  const allocation = getAdaptiveVideoBitrateAllocations(
    { bitrate: 4_000_000, adaptiveQuality: true },
    ['viewer-a', 'viewer-b', 'viewer-c'],
  );
  assert.deepEqual([...allocation], [
    ['viewer-a', 1_333_333],
    ['viewer-b', 1_333_333],
    ['viewer-c', 1_333_333],
  ]);
  assert.ok([...allocation.values()].reduce((sum, value) => sum + value, 0) <= 4_000_000);
});

test('stream quality: adaptive room allocations reuse a constrained peer share within the aggregate budget', () => {
  const allocation = getAdaptiveVideoBitrateAllocations(
    { bitrate: 4_000_000, adaptiveQuality: true },
    ['weak', 'strong'],
    new Map([['weak', 500_000], ['strong', 8_000_000]]),
  );
  assert.deepEqual([...allocation], [['weak', 425_000], ['strong', 3_575_000]]);
  assert.equal([...allocation.values()].reduce((sum, value) => sum + value, 0), 4_000_000);
});

test('stream quality: adaptive room allocations do not exceed measured headroom or selected budget', () => {
  const allocation = getAdaptiveVideoBitrateAllocations(
    { bitrate: 4_000_000, adaptiveQuality: true },
    ['weak', 'unknown'],
    new Map([['weak', 1_000_000]]),
  );
  assert.deepEqual([...allocation], [['weak', 850_000], ['unknown', 2_000_000]]);
  assert.ok([...allocation.values()].reduce((sum, value) => sum + value, 0) <= 4_000_000);
});

test('stream quality: disabling adaptive allocation keeps the selected cap for each peer', () => {
  const allocation = getAdaptiveVideoBitrateAllocations(
    { bitrate: 8_000_000, adaptiveQuality: false },
    ['viewer-a', 'viewer-b'],
    new Map([['viewer-a', 500_000]]),
  );
  assert.deepEqual([...allocation], [['viewer-a', 8_000_000], ['viewer-b', 8_000_000]]);
});

test('stream quality: supported frame rates survive normalization', () => {
  for (const fps of [15, 24, 30, 60, 250, undefined]) {
    const expected = fps === 30 ? 30 : 60;
    assert.equal(resolveStreamQuality({ fps }).fps, expected);
    assert.deepEqual(getCaptureConstraints({ fps }).video.frameRate, { ideal: expected, max: expected });
  }
});

test('adaptive senders stay within a low video budget in a larger group', () => {
  const viewers = 6;
  const { maxBitrate } = getVideoEncodingParameters({ bitrate: 700_000 }, viewers);
  assert.equal(maxBitrate, Math.floor(700_000 / viewers));
  assert.ok(maxBitrate * viewers <= 700_000);
});
