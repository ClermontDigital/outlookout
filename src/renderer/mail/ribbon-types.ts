import type { MenuItem } from '../lib/ui.tsx';

export type RibbonItem = {
  id: string; label: string; icon: string; size?: 'large' | 'small';
  /** Runs on click. With a menu as well, the button splits: this on the left, the menu on the arrow. */
  run?: (el: HTMLElement) => void;
  menu?: () => MenuItem[];
  disabled?: boolean; active?: boolean; tone?: 'blue' | 'green' | 'purple' | 'red' | 'orange'; tip?: string;
};
export type RibbonGroup = { label: string; items: RibbonItem[] };
export type RibbonTab = { id: string; label: string; groups: RibbonGroup[] };
