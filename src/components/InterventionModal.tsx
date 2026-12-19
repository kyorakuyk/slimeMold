/**
 * Publishes live intervention requests to Inbox without taking over the whole window.
 * Resolution and cancellation remain owned by the existing intervention registry.
 */
import { useEffect } from 'react';
import { getPendingInterventions, subscribeToInterventions, type InterveneRequest } from '../engine/intervention';

interface InterventionInboxObserverProps {
  onRequestsChange: (requests: InterveneRequest[]) => void;
}

export default function InterventionInboxObserver({ onRequestsChange }: InterventionInboxObserverProps) {
  useEffect(() => {
    const publish = () => onRequestsChange(getPendingInterventions());
    const unsubscribe = subscribeToInterventions(publish);
    publish();
    return unsubscribe;
  }, [onRequestsChange]);

  return null;
}
