import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, ButtonGroup, DatePicker, DynamicTable, EmptyState, Inline, Label, Link, LoadingButton,
  SectionMessage, Select, Stack, Strong, Tab, TabList, TabPanel, Tabs, Text, User, xcss,
} from '@forge/react';
import { requestJira } from '@forge/bridge';
import { formatHours } from '../lib/duration.js';
import { sumWorklogs, totalsBy, worklogsToCsv } from '../lib/worklog.js';
import { call } from './call.js';
import { download } from './download.js';
import { Settings } from './Settings.jsx';

const iso = (d) => d.toLocaleDateString('sv-SE'); // YYYY-MM-DD in the user's time zone
const monthRange = (offset) => {
  const now = new Date();
  return { from: iso(new Date(now.getFullYear(), now.getMonth() + offset, 1)), to: iso(new Date(now.getFullYear(), now.getMonth() + offset + 1, 0)) };
};

const PERIODS = [
  { label: 'This month', value: 'this-month', range: () => monthRange(0) },
  { label: 'Last month', value: 'last-month', range: () => monthRange(-1) },
  { label: 'Custom', value: 'custom' },
];

// Fixed control widths keep the filter row aligned at any page width.
const width = {
  period: xcss({ width: '180px' }),
  date: xcss({ width: '160px' }),
  projects: xcss({ width: '100%', maxWidth: '536px' }), // = period + 2 dates + gaps, so the rows line up
};

// Label above a fixed-width control, so every control in a row has the same height.
const Field = ({ id, label, size, children }) => (
  <Box xcss={size}>
    <Stack space="space.050">
      <Label labelFor={id}>{label}</Label>
      {children}
    </Stack>
  </Box>
);

const head = (columns) => ({ cells: columns.map(([content, w], i) => ({ key: String(i), content, width: w })) });
const hoursCells = (g) => [
  { key: 'worked', content: formatHours(g.timeSpentSeconds) },
  { key: 'charged', content: formatHours(g.chargedSeconds) },
];

// Charged hours across projects for a date range: totals, by issue, by person, and a worklog-level CSV.
const Report = () => {
  const [period, setPeriod] = useState(PERIODS[0]);
  const [range, setRange] = useState(PERIODS[0].range());
  const [projects, setProjects] = useState([]);
  const [selected, setSelected] = useState([]);
  const [worklogs, setWorklogs] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(0); // worklogs read so far, while a long report loads

  useEffect(() => {
    // shortcut: lists the first 100 projects the user can see; add search-as-you-type if a site has more.
    requestJira('/rest/api/3/project/search?maxResults=100&orderBy=name')
      .then((res) => res.json())
      .then((body) => setProjects((body.values ?? []).map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }))))
      .catch((e) => console.error('Could not load projects', e));
  }, []);

  const choosePeriod = (option) => {
    setPeriod(option);
    if (option.range) setRange(option.range());
  };
  const chooseDate = (key) => (value) => {
    setRange({ ...range, [key]: value });
    setPeriod(PERIODS[2]); // editing a date by hand makes the period custom
  };

  const run = async () => {
    setLoading(true);
    setError(null);
    setLoaded(0);
    try {
      // The backend answers a long range in parts: call again with its nextCursor until there is none.
      const all = [];
      let cursor;
      do {
        const res = await call('getReport', { ...range, projectKeys: selected.map((o) => o.value), cursor });
        all.push(...res.worklogs);
        setLoaded(all.length);
        cursor = res.nextCursor;
      } while (cursor);
      setWorklogs(all);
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
      <Stack space="space.200">
        <Inline space="space.200" shouldWrap>
          <Field id="period" label="Period" size={width.period}>
            <Select id="period" options={PERIODS} value={period} onChange={choosePeriod} />
          </Field>
          <Field id="from" label="From" size={width.date}>
            <DatePicker id="from" value={range.from} onChange={chooseDate('from')} weekStartDay={1} />
          </Field>
          <Field id="to" label="To" size={width.date}>
            <DatePicker id="to" value={range.to} onChange={chooseDate('to')} weekStartDay={1} />
          </Field>
        </Inline>
        <Field id="projects" label="Projects" size={width.projects}>
          <Select id="projects" isMulti options={projects} value={selected} onChange={(v) => setSelected(v ?? [])} placeholder="All projects" />
        </Field>
        <ButtonGroup label="Report actions">
          <LoadingButton appearance="primary" isLoading={loading} onClick={run}>Show report</LoadingButton>
          <Button isDisabled={loading || !worklogs?.length} onClick={exportCsv}>Export CSV</Button>
        </ButtonGroup>
        {loading && loaded > 0 && <Text>{`Loading… ${loaded} worklogs so far`}</Text>}
      </Stack>

      {error && <SectionMessage appearance="warning"><Text>{error}</Text></SectionMessage>}
      {worklogs?.length === 0 && <EmptyState header="No worklogs" description="Nothing was logged in this period for the selected projects." />}
      {worklogs?.length > 0 && (
        <Stack space="space.200">
          <Text>
            Worked <Strong>{formatHours(totals.timeSpentSeconds)}</Strong> · Charged <Strong>{formatHours(totals.chargedSeconds)}</Strong>
            {` · ${worklogs.length} worklogs on ${byIssue.length} issues`}
          </Text>
          <Tabs id="report-tabs">
            <TabList>
              <Tab>By issue</Tab>
              <Tab>By person</Tab>
            </TabList>
            <TabPanel>
              <Box xcss={xcss({ width: '100%', paddingTop: 'space.200' })}>
                <DynamicTable
                  head={head([['Issue', 12], ['Summary', 58], ['Worked', 15], ['Charged', 15]])}
                  isFixedSize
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
              </Box>
            </TabPanel>
            <TabPanel>
              <Box xcss={xcss({ width: '100%', paddingTop: 'space.200' })}>
                <DynamicTable
                  head={head([['Person', 70], ['Worked', 15], ['Charged', 15]])}
                  isFixedSize
                  rows={byPerson.map((g) => ({
                    key: g.key,
                    cells: [{ key: 'user', content: <User accountId={g.key} /> }, ...hoursCells(g)],
                  }))}
                />
              </Box>
            </TabPanel>
          </Tabs>
        </Stack>
      )}
    </Stack>
  );
};

// The page: the report, plus a Settings tab for Jira admins and app managers (the backend decides who sees it).
const Page = () => {
  const [settings, setSettings] = useState(null);

  useEffect(() => {
    call('getSettings').then(setSettings).catch((e) => console.error('Could not load settings', e));
  }, []);

  // Always the same tree, with the Settings tab added once allowed: swapping trees would remount the report and lose its filters.
  return (
    <Tabs id="page-tabs">
      <TabList>
        <Tab>Report</Tab>
        {settings?.allowed && <Tab>Settings</Tab>}
      </TabList>
      <TabPanel>
        <Box xcss={xcss({ width: '100%', paddingTop: 'space.200' })}><Report /></Box>
      </TabPanel>
      {settings?.allowed && (
        <TabPanel>
          <Box xcss={xcss({ width: '100%', paddingTop: 'space.200' })}><Settings settings={settings} /></Box>
        </TabPanel>
      )}
    </Tabs>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <Page />
  </React.StrictMode>,
);
