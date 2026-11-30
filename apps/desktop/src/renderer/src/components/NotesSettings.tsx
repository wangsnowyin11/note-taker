import { useId } from 'react';
import type { SettingsPatch, SettingsView as SettingsData } from '@shared/index';

type Props = {
  view: SettingsData;
  onChange: (patch: SettingsPatch) => Promise<void>;
};

/** Settings > Notes (M3 "After the meeting"). */
export function NotesSettings({ view, onChange }: Props): React.JSX.Element {
  const ids = { auto: useId(), autoHelp: useId(), both: useId(), bothHelp: useId() };
  const set = (patch: SettingsPatch): void => void onChange(patch).catch(() => undefined);
  return (
    <>
      <h2>Notes</h2>
      <div className="field field-check">
        <input id={ids.auto} type="checkbox" checked={view.settings.autoNotes} aria-describedby={ids.autoHelp} onChange={(e) => set({ autoNotes: e.target.checked })} />
        <label htmlFor={ids.auto}>Write notes when a meeting ends</label>
        <p id={ids.autoHelp} className="field-help">
          Summary, key points per person, decisions, action items and bookmarked moments, in your language. Each set of notes is one
          request to Claude and counts against your plan or key. When off, write them from the meeting's Notes tab.
        </p>
      </div>
      <div className="field field-check">
        <input
          id={ids.both}
          type="checkbox"
          checked={view.settings.notesAlsoInMeetingLang}
          aria-describedby={ids.bothHelp}
          onChange={(e) => set({ notesAlsoInMeetingLang: e.target.checked })}
        />
        <label htmlFor={ids.both}>Also in the meeting's language</label>
        <p id={ids.bothHelp} className="field-help">
          When the meeting was held in another language than yours, write a second set of notes in that language (a second request),
          for sending to the other participants.
        </p>
      </div>
    </>
  );
}
