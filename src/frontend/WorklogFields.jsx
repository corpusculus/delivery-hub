import React from 'react';
import { DatePicker, HelperMessage, Label, Stack, TextArea, Textfield } from '@forge/react';

export const today = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD in the user's time zone

// Controlled inputs shared by "Log work" (field dialog) and "Edit worklog" (worklog tab).
// values: { timeSpent, charged, started, comment, remaining }; showRemaining hides the remaining input when editing.
export const WorklogFields = ({ values, onChange, showRemaining = true }) => {
  const set = (key) => (e) => onChange({ ...values, [key]: e?.target ? e.target.value : e });
  return (
    <Stack space="space.100">
      <Label labelFor="timeSpent">Time spent</Label>
      <Textfield id="timeSpent" value={values.timeSpent} onChange={set('timeSpent')} placeholder="e.g. 2h 30m" />
      <Label labelFor="charged">Charged to customer</Label>
      <Textfield id="charged" value={values.charged} onChange={set('charged')} placeholder={values.timeSpent || 'same as time spent'} />
      <HelperMessage>Leave empty to charge the time spent. Enter 0 if not billable.</HelperMessage>
      <Label labelFor="started">Date</Label>
      <DatePicker id="started" value={values.started} onChange={set('started')} weekStartDay={1} />
      {showRemaining && (
        <>
          <Label labelFor="remaining">Remaining estimate</Label>
          <Textfield id="remaining" value={values.remaining} onChange={set('remaining')} placeholder="automatic" />
        </>
      )}
      <Label labelFor="comment">Work description</Label>
      <TextArea id="comment" value={values.comment} onChange={set('comment')} />
    </Stack>
  );
};
