import { Menu, nativeImage, Tray, type MenuItemConstructorOptions, type NativeImage } from 'electron';
import { trayIconBitmap } from './trayIcon';
import type { TrayItemId, TrayModel, TrayState } from './trayModel';

function icon(state: TrayState): NativeImage {
  const image = nativeImage.createFromBitmap(trayIconBitmap(state, 16), { width: 16, height: 16, scaleFactor: 1 });
  image.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: trayIconBitmap(state, 32) });
  // macOS draws a template image in the menu bar's own colour, light or dark.
  image.setTemplateImage(true);
  return image;
}

/** The menu-bar (macOS) / notification-area (Windows) item. */
export class TrayItemView {
  private tray: Tray | null = null;
  private shown: string | null = null;
  private readonly icons = new Map<TrayState, NativeImage>();

  constructor(private readonly onAction: (id: TrayItemId) => void) {}

  update(model: TrayModel): void {
    const signature = JSON.stringify(model);
    if (signature === this.shown) return;
    this.shown = signature;
    let image = this.icons.get(model.state);
    if (!image) this.icons.set(model.state, (image = icon(model.state)));
    if (!this.tray) this.tray = new Tray(image);
    else this.tray.setImage(image);
    this.tray.setToolTip(model.tooltip);
    const template: MenuItemConstructorOptions[] = model.items.map((item) =>
      item.kind === 'separator'
        ? { type: 'separator' }
        : {
            id: item.id,
            label: item.label,
            enabled: item.enabled,
            ...(item.checked === undefined ? {} : { type: 'checkbox' as const, checked: item.checked }),
            click: () => this.onAction(item.id),
          },
    );
    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  dispose(): void {
    this.tray?.destroy();
    this.tray = null;
    this.shown = null;
  }
}
