import { desktopScript } from '../desktop-runtime.js';
import { hostScript, type RunSpec, type Upload } from '../launcher.js';
import type { DesktopOptions } from './contract.js';

export function bootstrap(spec: RunSpec, upload: Upload, desktop?: DesktopOptions) {
  return desktop ? desktopScript(spec) : hostScript(spec, upload);
}
