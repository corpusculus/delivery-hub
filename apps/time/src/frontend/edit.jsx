import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Button, ErrorMessage, Label, LoadingButton, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition,
  SectionMessage, Stack, Tab, TabList, TabPanel, Tabs, Text, Textfield,
} from '@forge/react';
import { CustomFieldEdit } from '@forge/react/jira';
import { view } from '@forge/bridge';
import { DEFAULT_CFG, formatDuration, parseDuration } from '../lib/duration.js';
import { buildFieldValue, parseWorklogForm } from '../lib/worklog.js';
import { WorklogFields, today } from './WorklogFields.jsx';
import { call } from './call.js';

// Create screen: only an original estimate. The issue doesn't exist yet, so the value goes through view.submit.
const CreateEdit = ({ cfg }) => {
  const [text, setText] = useState('');
  const [error, setError] = useState(null);

  const onSubmit = useCallback(async () => {
    if (text.trim() === '') return view.submit(null);
    const s = parseDuration(text, cfg);
    if (s == null) return setError('Enter a duration like 2w 3d 4h 30m.');
    setError(null);
    await view.submit(buildFieldValue({ originalEstimateSeconds: s, remainingEstimateSeconds: s, timeSpentSeconds: 0, chargedSeconds: 0 }, cfg));
  }, [text, cfg]);

  return (
    <CustomFieldEdit onSubmit={onSubmit}>
      <Textfield value={text} onChange={(e) => setText(e.target.value)} placeholder="Original estimate, e.g. 1d 4h" />
      {error && <ErrorMessage>{error}</ErrorMessage>}
    </CustomFieldEdit>
  );
};

// Issue view: a modal to log work (with charged time) or change the estimate. Saves go through the resolver.
const IssueViewEdit = ({ extension, cfg }) => {
  const value = extension.fieldValue ?? {};
  const fmt = (s) => (s == null ? '' : formatDuration(s, cfg));
  const [tab, setTab] = useState(0);
  const [worklog, setWorklog] = useState({ timeSpent: '', charged: '', started: today(), comment: '', remaining: '' });
  const [estimate, setEstimate] = useState({ original: fmt(value.originalEstimateSeconds), remaining: fmt(value.remainingEstimateSeconds) });
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const target = { issueId: String(extension.issue.id), fieldId: extension.fieldId };

  const save = async (name, payload) => {
    setSaving(true);
    setError(null);
    try {
      await call(name, { ...target, ...payload });
      await view.close();
    } catch (e) {
      setError(e.message);
      setSaving(false);
    }
  };

  const saveWorklog = () => {
    const { payload, error: formError } = parseWorklogForm(worklog, cfg);
    return formError ? setError(formError) : save('logWork', payload);
  };

  const saveEstimate = () => {
    const texts = [estimate.original.trim(), estimate.remaining.trim()];
    if (texts.some((t) => t !== '' && parseDuration(t, cfg) == null)) return setError('Enter durations like 1d 4h.');
    // An emptied box is sent as null, which clears that estimate.
    const [originalEstimateSeconds, remainingEstimateSeconds] = texts.map((t) => (t === '' ? null : parseDuration(t, cfg)));
    // An empty remaining box with no remaining to clear is left out, so a first original estimate also sets remaining.
    const noRemainingToClear = remainingEstimateSeconds === null && value.remainingEstimateSeconds == null;
    return save('setEstimate', { originalEstimateSeconds, remainingEstimateSeconds: noRemainingToClear ? undefined : remainingEstimateSeconds });
  };

  return (
    <ModalTransition>
      <Modal onClose={view.close}>
        <ModalHeader>
          <ModalTitle>{extension.fieldName ?? 'Time tracking'}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          <Stack space="space.200">
            <Text>{`Logged ${fmt(value.timeSpentSeconds ?? 0)} · charged ${fmt(value.chargedSeconds ?? 0)}` +
              (value.originalEstimateSeconds != null ? ` · original estimate ${fmt(value.originalEstimateSeconds)}` : '')}</Text>
            <Tabs id="tt-tabs" selected={tab} onChange={(i) => { setTab(i); setError(null); }}>
              <TabList>
                <Tab>Log work</Tab>
                <Tab>Estimate</Tab>
              </TabList>
              <TabPanel>
                <WorklogFields values={worklog} onChange={setWorklog} />
              </TabPanel>
              <TabPanel>
                <Stack space="space.100">
                  <Label labelFor="original">Original estimate</Label>
                  <Textfield id="original" value={estimate.original} onChange={(e) => setEstimate({ ...estimate, original: e.target.value })} />
                  <Label labelFor="remainingEst">Remaining estimate</Label>
                  <Textfield id="remainingEst" value={estimate.remaining} onChange={(e) => setEstimate({ ...estimate, remaining: e.target.value })} />
                </Stack>
              </TabPanel>
            </Tabs>
            {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
          </Stack>
        </ModalBody>
        <ModalFooter>
          <Button appearance="subtle" onClick={view.close}>Cancel</Button>
          <LoadingButton appearance="primary" isLoading={saving} onClick={tab === 0 ? saveWorklog : saveEstimate}>
            {tab === 0 ? 'Log work' : 'Save estimate'}
          </LoadingButton>
        </ModalFooter>
      </Modal>
    </ModalTransition>
  );
};

const Edit = () => {
  const [extension, setExtension] = useState(null);
  useEffect(() => {
    view.getContext().then((context) => setExtension(context.extension));
  }, []);
  if (!extension) return null;
  const cfg = { ...DEFAULT_CFG, ...extension.configuration };
  return extension.renderContext === 'issue-view'
    ? <IssueViewEdit extension={extension} cfg={cfg} />
    : <CreateEdit cfg={cfg} />;
};

ForgeReconciler.render(
  <React.StrictMode>
    <Edit />
  </React.StrictMode>,
);
