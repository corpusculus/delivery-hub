import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Button, ButtonGroup, DatePicker, DynamicTable, EmptyState, Heading, Inline, Label, Link, LoadingButton,
  SectionMessage, Select, Stack, Tab, TabList, TabPanel, Tabs, Text, User,
} from '@forge/react';
import { invoke, requestJira } from '@forge/bridge';
import { formatHours } from '../lib/duration.js';
import { sumWorklogs, totalsBy, worklogsToCsv } from '../lib/worklog.js';
import { download } from './download.js';

const iso = (d) => d.toLocaleDateString('sv-SE'); // YYYY-MM-DD in the user's time zone
const monthRange = (offset) => {
  const now = new Date();
  return { from: iso(new Date(now.getFullYear(), now.getMonth() + offset, 1)), to: iso(new Date(now.getFullYear(), now.getMonth() + offset + 1, 0)) };
};

const hoursCells = (g) => [
  { key: 'worked', content: formatHours(g.timeSpentSeconds) },
  { key: 'charged', content: formatHours(g.chargedSeconds) },
];
const head = (...labels) => ({ cells: labels.map((content, i) => ({ key: String(i), content })) });

// Charged hours across projects for a date range: totals, by issue, by person, and a worklog-level CSV.
const Report = () => {
  const [range, setRange] = useState(monthRange(0));
  const [projects, setProjects] = useState([]);
  const [selected, setSelected] = useState([]);
  const [worklogs, setWorklogs] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    // shortcut: lists the first 100 projects the user can see; add search-as-you-type if a site has more.
    requestJira('/rest/api/3/project/search?maxResults=100&orderBy=name')
      .then((res) => res.json())
      .then((body) => setProjects((body.values ?? []).map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }))))
      .catch((e) => console.error('Could not load projects', e));
  }, []);

  const run = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await invoke('getReport', { ...range, projectKeys: selected.map((o) => o.value) });
      if (res?.error) throw new Error(res.error);
      setWorklogs(res.worklogs);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  const totals = worklogs && sumWorklogs(worklogs);
  const byIssue = worklogs ? totalsBy(worklogs, (w) => w.issueKey) : [];
  const byPerson = worklogs ? totalsBy(worklogs, (w) => w.authorAccountId) : [];
  const exportCsv = () => {
    const rows = [...worklogs].sort((a, b) => a.started.localeCompare(b.started)).map((w) => ({ ...w, accountId: w.authorAccountId }));
    download(`charged-hours-${range.from}-${range.to}.csv`, worklogsToCsv(rows));
  };

  return (
    <Stack space="space.300">
      <Heading size="medium">Charged hours report</Heading>
      <Inline space="space.200" alignBlock="end" shouldWrap>
        <Stack space="space.050">
          <Label labelFor="from">From</Label>
          <DatePicker id="from" value={range.from} onChange={(from) => setRange({ ...range, from })} weekStartDay={1} />
        </Stack>
        <Stack space="space.050">
          <Label labelFor="to">To</Label>
          <DatePicker id="to" value={range.to} onChange={(to) => setRange({ ...range, to })} weekStartDay={1} />
        </Stack>
        <ButtonGroup>
          <Button onClick={() => setRange(monthRange(0))}>This month</Button>
          <Button onClick={() => setRange(monthRange(-1))}>Last month</Button>
        </ButtonGroup>
      </Inline>
      <Stack space="space.050">
        <Label labelFor="projects">Projects</Label>
        <Select id="projects" isMulti options={projects} value={selected} onChange={(v) => setSelected(v ?? [])} placeholder="All projects" />
      </Stack>
      <Inline space="space.100">
        <LoadingButton appearance="primary" isLoading={loading} onClick={run}>Show report</LoadingButton>
        {worklogs?.length > 0 && <Button onClick={exportCsv}>Export CSV</Button>}
      </Inline>

      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
      {worklogs?.length === 0 && <EmptyState header="No worklogs" description="Nothing was logged in this range for the selected projects." />}
      {worklogs?.length > 0 && (
        <Stack space="space.200">
          <Text>
            {`Worked ${formatHours(totals.timeSpentSeconds)} · Charged ${formatHours(totals.chargedSeconds)} · ` +
              `${worklogs.length} worklogs on ${byIssue.length} issues`}
          </Text>
          <Tabs id="report-tabs">
            <TabList>
              <Tab>By issue</Tab>
              <Tab>By person</Tab>
            </TabList>
            <TabPanel>
              <DynamicTable
                head={head('Issue', 'Summary', 'Worked', 'Charged')}
                rowsPerPage={50}
                rows={byIssue.map((g) => ({
                  key: g.key,
                  cells: [
                    { key: 'issue', content: <Link href={`/browse/${g.key}`} openNewTab>{g.key}</Link> },
                    { key: 'summary', content: g.first.summary },
                    ...hoursCells(g),
                  ],
                }))}
              />
            </TabPanel>
            <TabPanel>
              <DynamicTable
                head={head('Person', 'Worked', 'Charged')}
                rows={byPerson.map((g) => ({
                  key: g.key,
                  cells: [{ key: 'user', content: <User accountId={g.key} /> }, ...hoursCells(g)],
                }))}
              />
            </TabPanel>
          </Tabs>
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <Report />
  </React.StrictMode>,
);
