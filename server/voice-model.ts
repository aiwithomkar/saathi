export const DEFAULT_VOICE_MODEL = 'saathi-decisions-v1';

/** Register a new model name when moving endpoint origins. Existing model
 * registrations keep their original endpoint/key and remain available. */
export function configuredVoiceModel(value: string | undefined = process.env.SAATHI_VOICE_MODEL): string {
  const model = value?.trim() || DEFAULT_VOICE_MODEL;
  if (model.length > 80 || !/^saathi-decisions-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(model)) {
    throw new Error('SAATHI_VOICE_MODEL must be a Saathi Decisions model name containing lowercase letters, digits and hyphens.');
  }
  return model;
}
