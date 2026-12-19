import type { ProjectControlSnapshot } from './types';

export function findSourceMessage(control: ProjectControlSnapshot, projectId: string, sessionId: string, messageId: string) {
  const sessions = control.sessions.filter(s => s.id === sessionId);
  if (sessions.length !== 1 || sessions[0].projectId !== projectId) return;
  const messages = sessions[0].messages.filter(message => message.id === messageId);
  if (messages.length === 1 && messages[0].role === 'user') return messages[0];
}
