import { useState, type ComponentProps } from 'react';
import { BriefcaseBusiness, MessageSquare } from 'lucide-react';
import { useT } from '../i18n/useT';
import FoyerWorkspace, { FoyerSwitch } from './FoyerWorkspace';
import ProjectDesk from './ProjectDesk';

type DeskPorts = ComponentProps<typeof ProjectDesk>;
export default function FoyerShell({ projectId, onBack, onSettings, ...desk }: DeskPorts & { projectId: string | null; onBack: () => void; onSettings: () => void }) {
  const t = useT('foyer');
  const [view, setView] = useState<'discussion' | 'project'>(() => new URLSearchParams(window.location.search).get('view') === 'project' ? 'project' : 'discussion');
  return <div className="foyer-shell">
    <div className="foyer-toolbar">
    <nav className="foyer-shell-nav" aria-label={t('desk.views')}>
      <button type="button" aria-pressed={view === 'discussion'} onClick={() => setView('discussion')}><MessageSquare size={17} />{t('desk.discuss')}</button>
      <button type="button" aria-pressed={view === 'project'} onClick={() => setView('project')}><BriefcaseBusiness size={17} />{t('desk.projects')}</button>
    </nav>
    <FoyerSwitch open onToggle={onBack} onSettings={onSettings} />
    </div>
    {view === 'discussion' ? <FoyerWorkspace key={JSON.stringify(projectId)} projectId={projectId} />
      : <ProjectDesk key={JSON.stringify(projectId)} {...desk} />}
  </div>;
}
