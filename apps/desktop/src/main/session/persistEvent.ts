import type { TranscriptEvent } from '@shared/events';
import type { Store } from '../store';

/**
 * Writes the durable part of a transcript event to the store. Runs BEFORE the
 * event is broadcast, so anything a window has seen as final is already on disk.
 *
 * Not persisted here: partials (transient by definition) and translation
 * events (the Translator stores finished translations itself, M2).
 */
export function persistEvent(store: Store, event: TranscriptEvent): void {
  switch (event.type) {
    case 'turn.started':
      store.transaction(() => {
        store.ensureSpeaker(event.meetingId, event.speaker);
        store.insertTurn(event.turn);
      });
      return;
    case 'utterance.final':
      store.insertUtterance(event.utterance);
      return;
    case 'speaker.renamed':
      store.renameSpeaker(event.meetingId, event.speakerKey, event.displayName);
      return;
    case 'keypoints.updated':
      store.putKeyPoints({
        meetingId: event.meetingId,
        lang: event.lang,
        state: event.state,
        updatedAt: event.updatedAt,
      });
      return;
    case 'utterance.partial':
    case 'translation.requested':
    case 'translation.delta':
      return;
    default:
      event satisfies never;
  }
}
