declare module '@novnc/novnc' {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, channel: RTCDataChannel);
    scaleViewport: boolean;
    disconnect(): void;
    clipboardPasteFrom(text: string): void;
  }
}
