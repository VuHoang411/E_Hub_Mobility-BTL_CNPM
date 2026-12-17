import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  getTelemetryIgnoreReason,
  isTelemetryOutdated,
} from '../src/modules/operations/service.js';

describe('UC14 telemetry ordering and freshness', () => {
  const existing = {
    seq: '12',
    sensor_ts: '2026-12-15T07:00:00.000Z',
    source_priority: 2,
  };

  test('ignores a message with an older sensor timestamp', () => {
    assert.equal(
      getTelemetryIgnoreReason(existing, {
        sensorTs: new Date('2026-12-15T06:59:59.000Z'),
        seq: 13,
        hasSequence: true,
        sourcePriority: 3,
      }),
      'STALE_TIMESTAMP'
    );
  });

  test('ignores duplicate or older sequence numbers', () => {
    assert.equal(
      getTelemetryIgnoreReason(existing, {
        sensorTs: new Date('2026-12-15T07:00:01.000Z'),
        seq: 12,
        hasSequence: true,
        sourcePriority: 3,
      }),
      'STALE_SEQUENCE'
    );
  });

  test('does not let a lower-priority source overwrite the latest sample', () => {
    assert.equal(
      getTelemetryIgnoreReason(existing, {
        sensorTs: new Date('2026-12-15T07:00:01.000Z'),
        seq: 13,
        hasSequence: true,
        sourcePriority: 1,
      }),
      'LOWER_SOURCE_PRIORITY'
    );
  });

  test('accepts a newer sample from an equal or higher-priority source', () => {
    assert.equal(
      getTelemetryIgnoreReason(existing, {
        sensorTs: new Date('2026-12-15T07:00:01.000Z'),
        seq: 13,
        hasSequence: true,
        sourcePriority: 2,
      }),
      null
    );
  });

  test('marks telemetry outdated only after the configured freshness window', () => {
    const now = new Date('2026-12-15T07:05:00.000Z');
    assert.equal(isTelemetryOutdated('2026-12-15T07:00:00.000Z', now, 5), false);
    assert.equal(isTelemetryOutdated('2026-12-15T06:59:59.000Z', now, 5), true);
  });
});
