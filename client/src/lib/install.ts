import { create } from 'zustand';

/** Chrome, Edge and Samsung Internet hand over their install dialog through this event. */
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface InstallState {
  prompt: InstallPromptEvent | null;
}

export const useInstall = create<InstallState>()(() => ({ prompt: null }));

/** Must run before the page finishes loading, or the event is missed. */
export function listenForInstall(): void {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    useInstall.setState({ prompt: event as InstallPromptEvent });
  });
  window.addEventListener('appinstalled', () => useInstall.setState({ prompt: null }));
}

export async function install(): Promise<void> {
  const { prompt } = useInstall.getState();
  if (!prompt) return;
  await prompt.prompt();
  await prompt.userChoice;
  // The browser allows each event to be used once.
  useInstall.setState({ prompt: null });
}
