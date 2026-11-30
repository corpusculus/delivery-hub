import React, { useState } from 'react';
import {
  Box, EmptyState, Heading, HelperMessage, Label, LoadingButton, SectionMessage, Stack, Text, TextArea, UserPicker, xcss,
} from '@forge/react';
import { call } from './call.js';
import { ConfigForm } from './ConfigForm.jsx';

const section = xcss({ maxWidth: '536px' });

// Who may change the settings besides Jira admins: users and Jira groups (by name, one per line).
const Managers = ({ managers }) => {
  const [accountIds, setAccountIds] = useState(managers.accountIds);
  const [groupText, setGroupText] = useState(managers.groups.join('\n'));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const groups = groupText.split('\n').map((g) => g.trim()).filter(Boolean);
      await call('saveManagers', { accountIds, groups });
      setMessage({ appearance: 'success', text: 'App managers saved.' });
    } catch (e) {
      setMessage({ appearance: 'warning', text: e.message });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Stack space="space.150">
      <Heading size="medium">App managers</Heading>
      <Text>App managers can change these settings, like Jira admins. With nobody listed, only Jira admins can.</Text>
      <UserPicker
        name="accountIds"
        label="Users"
        isMulti
        defaultValue={managers.accountIds}
        // With isMulti the picker reports every selected user; [].concat also copes with a single one or none.
        onChange={(users) => setAccountIds([].concat(users ?? []).map((u) => u.id))}
      />
      <Stack space="space.050">
        <Label labelFor="manager-groups">Groups</Label>
        <TextArea id="manager-groups" defaultValue={groupText} onChange={(e) => setGroupText(e.target.value)} />
        <HelperMessage>One Jira group name per line, exactly as Jira shows it.</HelperMessage>
      </Stack>
      {message && <SectionMessage appearance={message.appearance}><Text>{message.text}</Text></SectionMessage>}
      <Box>
        <LoadingButton appearance="primary" isLoading={saving} onClick={save}>Save app managers</LoadingButton>
      </Box>
    </Stack>
  );
};

// The Settings tab of the Delivery Hub Time page: the managers list, then the settings of every context of every field.
export const Settings = ({ settings }) => (
  <Box xcss={section}>
    <Stack space="space.400">
      <Managers managers={settings.managers} />
      <Stack space="space.150">
        <Heading size="medium">Field settings</Heading>
        {settings.fields.length === 0 && <EmptyState header="No fields yet" description='Add a "Time tracking (charged)" field in Jira first.' />}
        {settings.fields.map((field) => field.contexts.map((ctx) => (
          <Stack key={`${field.id}-${ctx.id}`} space="space.050">
            <Heading size="xsmall">{`${field.name} · ${ctx.name}`}</Heading>
            <ConfigForm
              config={ctx.cfg}
              onSave={(configuration) => call('saveFieldConfig', { fieldId: field.id, configId: ctx.id, configuration })}
            />
          </Stack>
        )))}
      </Stack>
    </Stack>
  </Box>
);
