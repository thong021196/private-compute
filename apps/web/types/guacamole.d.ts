/** Minimal typings for guacamole-common-js 1.6 (the package ships none). */
declare module 'guacamole-common-js' {
  namespace Guacamole {
    class Status {
      code: number;
      message?: string;
      isError(): boolean;
    }
    interface Tunnel {
      onerror: ((status: Status) => void) | null;
      onstatechange: ((state: number) => void) | null;
    }
    class WebSocketTunnel implements Tunnel {
      constructor(url: string);
      onerror: ((status: Status) => void) | null;
      onstatechange: ((state: number) => void) | null;
    }
    interface OutputStream {
      onack: ((status: Status) => void) | null;
    }
    class Display {
      getElement(): HTMLElement;
      getWidth(): number;
      getHeight(): number;
      scale(scale: number): void;
      showCursor(shown: boolean): void;
      onresize: ((width: number, height: number) => void) | null;
    }
    class Client {
      constructor(tunnel: Tunnel);
      connect(data?: string): void;
      disconnect(): void;
      getDisplay(): Display;
      sendMouseState(state: Mouse.State, applyDisplayScale?: boolean): void;
      sendKeyEvent(pressed: 0 | 1 | boolean, keysym: number): void;
      sendSize(width: number, height: number): void;
      createFileStream(mimetype: string, filename: string): OutputStream;
      onstatechange: ((state: number) => void) | null;
      onerror: ((status: Status) => void) | null;
      onclipboard: unknown;
      onname: ((name: string) => void) | null;
    }
    class Mouse {
      constructor(element: HTMLElement);
      onEach(types: string[], handler: (e: { state: Mouse.State }) => void): void;
      onmousedown: ((state: Mouse.State) => void) | null;
      onmouseup: ((state: Mouse.State) => void) | null;
      onmousemove: ((state: Mouse.State) => void) | null;
    }
    namespace Mouse {
      class State {
        x: number;
        y: number;
      }
    }
    class Keyboard {
      constructor(element: Document | HTMLElement);
      onkeydown: ((keysym: number) => boolean | undefined) | null;
      onkeyup: ((keysym: number) => void) | null;
      reset(): void;
    }
    class BlobWriter {
      constructor(stream: OutputStream);
      sendBlob(blob: Blob): void;
      onprogress: ((blob: Blob, offset: number) => void) | null;
      oncomplete: ((blob: Blob) => void) | null;
      onerror: ((blob: Blob, offset: number, error: Status) => void) | null;
    }
  }
  export default Guacamole;
}
