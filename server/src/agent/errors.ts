/** Expected input failures only: messages are fixed here, never taken from an internal error. */
const messages = {
  REP_REQUIRED: 'repId مطلوب لتحليل المسار',
  REP_NOT_FOUND: 'المهندس غير موجود',
} as const;
export class AgentInputError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name='AgentInputError';
  }
}
