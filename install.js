// Installation is independent of verified offline readiness.
export class PhoneInstall {
  constructor({ host = window, onChange = () => {}, showHelp = () => {} } = {}) {
    this.host = host;
    this.onChange = onChange;
    this.showHelp = showHelp;
    this.ready = false;
    this.prompt = null;
    this.busy = false;
    this.displayMode = host.matchMedia('(display-mode: standalone)');
    this.installed = this.displayMode.matches || host.navigator?.standalone === true;
    host.addEventListener('beforeinstallprompt', event => {
      event.preventDefault();
      this.prompt = event;
      this.publish();
    });
    host.addEventListener('appinstalled', () => {
      this.installed = true;
      this.prompt = null;
      this.publish();
    });
    this.displayMode.addEventListener('change', event => {
      if (event.matches) this.installed = true;
      this.publish();
    });
    this.publish();
  }

  publish() {
    this.onChange({ ready: this.ready, installed: this.installed, busy: this.busy });
  }

  setReady(ready) {
    this.ready = ready === true;
    this.publish();
  }

  async save() {
    if (!this.ready || this.installed || this.busy) return;
    if (!this.prompt) { this.showHelp(); return; }
    const prompt = this.prompt;
    this.prompt = null;
    this.busy = true;
    this.publish();
    try {
      // No await before prompt(): preserve the user's click activation.
      await prompt.prompt();
    } catch {
      this.showHelp();
    } finally {
      this.busy = false;
      this.publish();
    }
  }
}
