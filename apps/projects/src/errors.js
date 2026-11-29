/** An error meant for the user: its message is shown as is. */
export class UserError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}
