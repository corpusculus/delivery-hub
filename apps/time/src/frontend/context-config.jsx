import React, { useEffect, useState } from 'react';
import ForgeReconciler from '@forge/react';
import { view } from '@forge/bridge';
import { DEFAULT_CFG } from '../lib/duration.js';
import { ConfigForm } from './ConfigForm.jsx';

// Per field-context settings, in Jira's own field configuration screen (Jira admins only).
// App managers edit the same settings in the Settings tab of the Delivery Hub Time page.
const ContextConfig = () => {
  const [config, setConfig] = useState(null);

  useEffect(() => {
    view.getContext().then(({ extension }) => setConfig({ ...DEFAULT_CFG, ...extension.configuration }));
  }, []);

  if (!config) return null;
  return <ConfigForm config={config} onSave={(configuration) => view.submit({ configuration })} onClose={view.close} />;
};

ForgeReconciler.render(
  <React.StrictMode>
    <ContextConfig />
  </React.StrictMode>,
);
