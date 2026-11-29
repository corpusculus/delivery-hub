import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Inline, Lozenge, ProgressBar, Stack, Text } from '@forge/react';
import { view } from '@forge/bridge';
import { DEFAULT_CFG, formatDuration } from '../lib/duration.js';

// Read view of the field on the issue: spent vs remaining bar, overrun warning, charged total.
const View = () => {
  const [extension, setExtension] = useState(null);

  useEffect(() => {
    view.getContext().then((context) => setExtension(context.extension));
  }, []);

  if (!extension) return null;

  const value = extension.fieldValue ?? {};
  const cfg = { ...DEFAULT_CFG, ...extension.configuration };
  const fmt = (s) => formatDuration(s, cfg);
  const spent = value.timeSpentSeconds ?? 0;
  const remaining = value.remainingEstimateSeconds ?? 0;
  const original = value.originalEstimateSeconds;
  const charged = value.chargedSeconds ?? 0;

  if (!spent && original == null) return <Text>No time logged</Text>;

  const over = original != null ? spent - original : 0;
  const right = over > 0
    ? <Lozenge appearance="moved">{`${fmt(over)} over estimate`}</Lozenge>
    : <Text>{spent || remaining ? `${fmt(remaining)} remaining` : `${fmt(original)} estimated`}</Text>;

  return (
    <Stack space="space.050">
      <ProgressBar value={spent + remaining > 0 ? Math.min(1, spent / (spent + remaining)) : 0} />
      <Inline spread="space-between">
        <Text>{spent ? `${fmt(spent)} logged` : 'No time logged'}</Text>
        {right}
      </Inline>
      <Text size="small">{`Charged: ${fmt(charged)}`}</Text>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <View />
  </React.StrictMode>,
);
