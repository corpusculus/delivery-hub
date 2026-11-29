import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Button, ButtonGroup, ErrorMessage, Form, FormFooter, FormSection, HelperMessage, Label, LoadingButton, RadioGroup, Textfield, useForm,
} from '@forge/react';
import { view } from '@forge/bridge';
import { DEFAULT_CFG } from '../lib/duration.js';

// Per field-context settings: how many hours make "1d" and how many days make "1w", and which time is copied into Jira's own work log.
const ContextConfig = () => {
  const [config, setConfig] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [copyToJira, setCopyToJira] = useState(null);
  const { handleSubmit, register, getFieldId, formState: { errors } } = useForm();

  useEffect(() => {
    view.getContext().then(({ extension }) => {
      const cfg = { ...DEFAULT_CFG, ...extension.configuration };
      setConfig(cfg);
      setCopyToJira(cfg.copyToJira);
    });
  }, []);

  const onSubmit = async ({ hoursPerDay, daysPerWeek }) => {
    setIsSaving(true);
    try {
      await view.submit({ configuration: { hoursPerDay: Number(hoursPerDay), daysPerWeek: Number(daysPerWeek), copyToJira } });
    } catch (e) {
      console.error(e);
      setIsSaving(false);
    }
  };

  if (!config) return null;

  // Decimals are allowed: many teams work 7.5-hour days.
  const between = (min, max) => ({
    required: true,
    validate: (v) => (Number(v) >= min && Number(v) <= max) || `Enter a number from ${min} to ${max}, e.g. 7.5`,
  });

  return (
    <Form onSubmit={handleSubmit(onSubmit)}>
      <FormSection>
        <Label labelFor={getFieldId('hoursPerDay')}>Hours per day</Label>
        <Textfield defaultValue={String(config.hoursPerDay)} {...register('hoursPerDay', between(1, 24))} />
        {errors.hoursPerDay && <ErrorMessage>{errors.hoursPerDay.message}</ErrorMessage>}
        <Label labelFor={getFieldId('daysPerWeek')}>Days per week</Label>
        <Textfield defaultValue={String(config.daysPerWeek)} {...register('daysPerWeek', between(1, 7))} />
        {errors.daysPerWeek && <ErrorMessage>{errors.daysPerWeek.message}</ErrorMessage>}
        <HelperMessage>Used to read and show "1d" and "1w" in this field.</HelperMessage>
        <Label labelFor="copyToJira">Copy to Jira's work log</Label>
        <RadioGroup
          name="copyToJira"
          value={copyToJira}
          onChange={(e) => setCopyToJira(e.target.value)}
          options={[
            { name: 'copyToJira', value: 'worked', label: 'Worked time (time the person spent)' },
            { name: 'copyToJira', value: 'charged', label: 'Charged time (when worked time includes waiting for the customer)' },
          ]}
        />
        <HelperMessage>Every worklog gets a copy in Jira's own work log, which the SAP export reads. Applies to worklogs saved or edited from now on.</HelperMessage>
      </FormSection>
      <FormFooter align="start">
        <ButtonGroup>
          <Button appearance="subtle" onClick={view.close}>Close</Button>
          <LoadingButton appearance="primary" type="submit" isLoading={isSaving}>Save</LoadingButton>
        </ButtonGroup>
      </FormFooter>
    </Form>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <ContextConfig />
  </React.StrictMode>,
);
