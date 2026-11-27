import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Button, ButtonGroup, ErrorMessage, Form, FormFooter, FormSection, HelperMessage, Label, LoadingButton, Textfield, useForm,
} from '@forge/react';
import { view } from '@forge/bridge';
import { DEFAULT_CFG } from '../lib/duration.js';

// Per field-context settings: how many hours make "1d" and how many days make "1w".
const ContextConfig = () => {
  const [config, setConfig] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const { handleSubmit, register, getFieldId, formState: { errors } } = useForm();

  useEffect(() => {
    view.getContext().then(({ extension }) => setConfig({ ...DEFAULT_CFG, ...extension.configuration }));
  }, []);

  const onSubmit = async ({ hoursPerDay, daysPerWeek }) => {
    setIsSaving(true);
    try {
      await view.submit({ configuration: { hoursPerDay: Number(hoursPerDay), daysPerWeek: Number(daysPerWeek) } });
    } catch (e) {
      console.error(e);
      setIsSaving(false);
    }
  };

  if (!config) return null;

  const between = (min, max) => ({
    required: true,
    validate: (v) => (Number.isInteger(Number(v)) && v >= min && v <= max) || `Enter a whole number from ${min} to ${max}`,
  });

  return (
    <Form onSubmit={handleSubmit(onSubmit)}>
      <FormSection>
        <Label labelFor={getFieldId('hoursPerDay')}>Hours per day</Label>
        <Textfield type="number" defaultValue={String(config.hoursPerDay)} {...register('hoursPerDay', between(1, 24))} />
        {errors.hoursPerDay && <ErrorMessage>{errors.hoursPerDay.message}</ErrorMessage>}
        <Label labelFor={getFieldId('daysPerWeek')}>Days per week</Label>
        <Textfield type="number" defaultValue={String(config.daysPerWeek)} {...register('daysPerWeek', between(1, 7))} />
        {errors.daysPerWeek && <ErrorMessage>{errors.daysPerWeek.message}</ErrorMessage>}
        <HelperMessage>Used to read and show "1d" and "1w" in this field.</HelperMessage>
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
