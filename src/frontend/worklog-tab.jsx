import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Button, ButtonGroup, DynamicTable, EmptyState, Heading, Inline, LoadingButton, Modal, ModalBody, ModalFooter,
  ModalHeader, ModalTitle, ModalTransition, SectionMessage, Spinner, Stack, Text, User, useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { formatDuration } from '../lib/duration.js';
import { canChangeWorklog, parseWorklogForm, sumWorklogs, worklogsToCsv } from '../lib/worklog.js';
import { WorklogFields } from './WorklogFields.jsx';

const call = async (name, payload) => {
  const res = await invoke(name, payload);
  if (res?.error) throw new Error(res.error);
  return res;
};

// shortcut: Blob + <a download> relies on UI Kit's iframe allowing downloads; confirmed by community reports, verify on the site.
const download = (filename, text) => {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
};

const EditModal = ({ worklog, cfg, onClose, onSaved }) => {
  const fmt = (s) => formatDuration(s, cfg);
  const [values, setValues] = useState({
    timeSpent: fmt(worklog.timeSpentSeconds), charged: fmt(worklog.chargedSeconds), started: worklog.started, comment: worklog.comment,
  });
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const { payload, error: formError } = parseWorklogForm(values, cfg);
    if (formError) return setError(formError);
    setSaving(true);
    try {
      const { remainingEstimateSeconds, ...rest } = payload; // remaining is adjusted automatically on edit
      await call('updateWorklog', { id: worklog.id, ...rest });
      onSaved();
    } catch (e) {
      setError(e.message);
      setSaving(false);
    }
  };

  return (
    <Modal onClose={onClose}>
      <ModalHeader><ModalTitle>Edit worklog</ModalTitle></ModalHeader>
      <ModalBody>
        <Stack space="space.200">
          <WorklogFields values={values} onChange={setValues} showRemaining={false} />
          {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <LoadingButton appearance="primary" isLoading={saving} onClick={save}>Save</LoadingButton>
      </ModalFooter>
    </Modal>
  );
};

const DeleteModal = ({ worklog, onClose, onSaved }) => {
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const remove = async () => {
    setSaving(true);
    try {
      await call('deleteWorklog', { id: worklog.id });
      onSaved();
    } catch (e) {
      setError(e.message);
      setSaving(false);
    }
  };
  return (
    <Modal onClose={onClose}>
      <ModalHeader><ModalTitle>Delete worklog?</ModalTitle></ModalHeader>
      <ModalBody>
        <Text>The time goes back to the remaining estimate. This can't be undone.</Text>
        {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <LoadingButton appearance="danger" isLoading={saving} onClick={remove}>Delete</LoadingButton>
      </ModalFooter>
    </Modal>
  );
};

const WorklogTab = () => {
  const context = useProductContext();
  const issue = context?.extension?.issue;
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [modal, setModal] = useState(null); // { kind: 'edit' | 'delete', worklog, cfg }

  const load = useCallback(() => {
    if (!issue) return;
    call('getIssueTime', { issueId: String(issue.id) }).then(setData, (e) => setError(e.message));
  }, [issue?.id]);

  useEffect(load, [load]);

  if (error) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (!data) return <Spinner label="Loading worklogs" />;
  if (data.fields.length === 0) return <EmptyState header="No worklogs yet" description="Log work from a time tracking field on this issue." />;

  const exportCsv = () => {
    const rows = data.fields.flatMap((f) => f.worklogs.map((w) => ({ ...w, issueKey: issue.key, fieldName: f.name, accountId: w.authorAccountId })));
    download(`worklogs-${issue.key}-${new Date().toISOString().slice(0, 10)}.csv`, worklogsToCsv(rows));
  };

  const closeModal = () => setModal(null);
  const savedModal = () => { setModal(null); load(); };

  return (
    <Stack space="space.300">
      <Inline spread="space-between">
        <Text>Worked vs charged time per field.</Text>
        <Button onClick={exportCsv}>Export CSV</Button>
      </Inline>
      {data.fields.map((field) => {
        const fmt = (s) => formatDuration(s, field.cfg);
        const totals = sumWorklogs(field.worklogs);
        const rows = [...field.worklogs].reverse().map((w) => {
          const isAuthor = w.authorAccountId === data.accountId;
          return {
            key: w.id,
            cells: [
              { key: 'date', content: w.started },
              { key: 'user', content: <User accountId={w.authorAccountId} /> },
              { key: 'worked', content: fmt(w.timeSpentSeconds) },
              { key: 'charged', content: fmt(w.chargedSeconds) },
              { key: 'comment', content: w.comment },
              {
                key: 'actions',
                content: (
                  <ButtonGroup>
                    {canChangeWorklog(data.perms, isAuthor, 'edit') && (
                      <Button appearance="subtle" spacing="compact" onClick={() => setModal({ kind: 'edit', worklog: w, cfg: field.cfg })}>Edit</Button>
                    )}
                    {canChangeWorklog(data.perms, isAuthor, 'delete') && (
                      <Button appearance="subtle" spacing="compact" onClick={() => setModal({ kind: 'delete', worklog: w })}>Delete</Button>
                    )}
                  </ButtonGroup>
                ),
              },
            ],
          };
        });
        return (
          <Stack key={field.id} space="space.100">
            <Heading size="small">{`${field.name} · worked ${fmt(totals.timeSpentSeconds)} · charged ${fmt(totals.chargedSeconds)}`}</Heading>
            <DynamicTable
              head={{ cells: ['Date', 'User', 'Worked', 'Charged', 'Comment', ''].map((c, i) => ({ key: String(i), content: c })) }}
              rows={rows}
              rowsPerPage={20}
            />
          </Stack>
        );
      })}
      <ModalTransition>
        {modal?.kind === 'edit' && <EditModal worklog={modal.worklog} cfg={modal.cfg} onClose={closeModal} onSaved={savedModal} />}
        {modal?.kind === 'delete' && <DeleteModal worklog={modal.worklog} onClose={closeModal} onSaved={savedModal} />}
      </ModalTransition>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <WorklogTab />
  </React.StrictMode>,
);
