import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultMeetingTitle } from '@shared/domain';
import type { AppEvent } from '@shared/events';
import { renameMeeting } from '../src/main/ipc/renameMeeting';
import { Store } from '../src/main/store';

let store: Store;
const broadcast = vi.fn<(event: AppEvent) => void>();
beforeEach(() => {
  store = new Store(':memory:');
  broadcast.mockClear();
  store.createMeeting({ id: 'm1', title: 'Weekly sync', scenario: 'online', startedAt: Date.UTC(2026, 10, 29, 10, 0), sourceLang: 'en', preferredLang: 'zh-Hans' });
});
afterEach(() => store.close());

describe('meetings.rename', () => {
  it('stores the trimmed title, returns the meeting and tells every window', () => {
    const meeting = renameMeeting({ store, broadcast }, { meetingId: 'm1', title: '  Design review ' });
    expect(meeting.title).toBe('Design review');
    expect(store.getMeeting('m1')?.title).toBe('Design review');
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({ type: 'meeting.renamed', meetingId: 'm1', title: 'Design review' });
  });

  it('works the same for a running meeting (no end time) and an ended one', () => {
    expect(store.getMeeting('m1')?.endedAt).toBeNull();
    renameMeeting({ store, broadcast }, { meetingId: 'm1', title: 'While running' });
    store.endMeeting('m1', Date.UTC(2026, 10, 29, 11, 0));
    renameMeeting({ store, broadcast }, { meetingId: 'm1', title: 'After it ended' });
    const saved = store.getMeeting('m1');
    expect(saved?.title).toBe('After it ended');
    expect(saved?.endedAt).toBe(Date.UTC(2026, 10, 29, 11, 0));
  });

  it('resets an empty title to the default one for the meeting start time', () => {
    const startedAt = store.getMeeting('m1')!.startedAt;
    const meeting = renameMeeting({ store, broadcast }, { meetingId: 'm1', title: '   ' });
    expect(meeting.title).toBe(defaultMeetingTitle(startedAt));
    expect(meeting.title).toMatch(/^Meeting \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(store.getMeeting('m1')?.title).toBe(meeting.title);
  });

  it('rejects an unknown meeting without an event', () => {
    expect(() => renameMeeting({ store, broadcast }, { meetingId: 'nope', title: 'X' })).toThrow('Unknown meeting');
    expect(broadcast).not.toHaveBeenCalled();
  });
});
