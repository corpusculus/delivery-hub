import { invoke } from '@forge/bridge';

// Calls a backend resolver. Resolvers report user-facing problems as { error }, so turn that into a thrown Error.
export const call = async (name, payload) => {
  const res = await invoke(name, payload);
  if (res?.error) throw new Error(res.error);
  return res;
};
