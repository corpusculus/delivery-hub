import React, { useState } from 'react';
import {
  Button, ButtonGroup, ErrorMessage, Form, FormFooter, FormSection, HelperMessage, Label, LoadingButton, Textfield, ValidMessage, useForm,
} from '@forge/react';
import { cfgError } from '../lib/duration.js';

// The settings of one field context: how many hours make "1d" and how many days make "1w".
// Used by Jira's field configuration screen (context-config.jsx) and by the Settings tab of the report page.
// onSave gets { hoursPerDay, daysPerWeek } as numbers; onClose (optional) adds a Close button.
export const ConfigForm = ({ config, onSave, onClose }) => {
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);
  const { handleSubmit, register, getFieldId, formState: { errors } } = useForm();

  const onSubmit = async ({ hoursPerDay, daysPerWeek }) => {
    setIsSaving(true);
    setError(null);
    setSaved(false);
    try {
      await onSave({ hoursPerDay: Number(hoursPerDay), daysPerWeek: Number(daysPerWeek) });
      setSaved(true);
    } catch (e) {
      console.error(e);
      setError(e.message);
    } finally {
      setIsSaving(false);
    }
  };

  // react-hook-form wants true for a valid value, or the message to show.
  const rules = (key) => ({ required: true, validate: (v) => cfgError(key, v) ?? true });

  return (
    <Form onSubmit={handleSubmit(onSubmit)}>
      <FormSection>
        <Label labelFor={getFieldId('hoursPerDay')}>Hours per day</Label>
        <Textfield defaultValue={String(config.hoursPerDay)} {...register('hoursPerDay', rules('hoursPerDay'))} />
        {errors.hoursPerDay && <ErrorMessage>{errors.hoursPerDay.message}</ErrorMessage>}
        <Label labelFor={getFieldId('daysPerWeek')}>Days per week</Label>
        <Textfield defaultValue={String(config.daysPerWeek)} {...register('daysPerWeek', rules('daysPerWeek'))} />
        {errors.daysPerWeek && <ErrorMessage>{errors.daysPerWeek.message}</ErrorMessage>}
        <HelperMessage>Used to read and show "1d" and "1w" in this field.</HelperMessage>
        {error && <ErrorMessage>{error}</ErrorMessage>}
        {saved && <ValidMessage>Saved.</ValidMessage>}
      </FormSection>
      <FormFooter align="start">
        <ButtonGroup>
          {onClose && <Button appearance="subtle" onClick={onClose}>Close</Button>}
          <LoadingButton appearance="primary" type="submit" isLoading={isSaving}>Save</LoadingButton>
        </ButtonGroup>
      </FormFooter>
    </Form>
  );
};
